import { readdir, readFile, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import * as z from "zod"
import {
  AtomicError,
  checkAtomicRecordingHealth,
  createAtomicWorkspaceService,
} from "../../../../../atomic-core/src/index"
import type { ResolvedOmoAtomicPolicy } from "../../../../../omo-config-core/src/index"
import { probeCodexAtomic } from "./runtime-probe"
import { codexAtomicStateRoot, errorCode, sessionRoot, withSession, writePrivate } from "./runtime-state"

const eventVerbs = {
  SessionStart: "session-start",
  UserPromptSubmit: "user-prompt-submit",
  PreToolUse: "pre-tool",
  PostToolUse: "post-tool",
  Stop: "stop",
  SessionEnd: "session-end",
} as const

const launch = z.strictObject({
  team: z.uuid(),
  member: z.string().min(1),
  workspace: z.string().regex(/^atomic-[a-f0-9]{32}$/),
  nonce: z.uuid(),
  cwd: z.string().min(1),
  repository: z.string().min(1),
  session: z.string().min(1),
  seen: z.array(z.string()).max(4096),
  pending: z.string().optional(),
  stoppedTurn: z.string().optional(),
})
type Launch = z.infer<typeof launch>
type Hook = Readonly<Record<string, unknown>> & {
  readonly session_id: string
  readonly cwd: string
  readonly hook_event_name: keyof typeof eventVerbs
  readonly turn_id?: string | undefined
}

function receiptPath(session: string) {
  return join(sessionRoot(session), "managed-launch.json")
}

export async function createLaunchReceipt(binding: Omit<Launch, "seen" | "pending" | "stoppedTurn">) {
  await withSession(binding.session, async () => {
    const path = receiptPath(binding.session)
    if (await readLaunchReceipt(binding.session)) throw new Error("Recorder launch receipt already exists")
    await writePrivate(path, JSON.stringify({ ...binding, seen: [] }))
  })
}

export async function readLaunchReceipt(session: string) {
  try {
    return launch.parse(JSON.parse(await readFile(receiptPath(session), "utf8")))
  } catch (error) {
    if (errorCode(error, "ENOENT")) return undefined
    throw error
  }
}

export async function codexManagedRecordingReceipts(repository: string) {
  const root = codexAtomicStateRoot()
  const directories = await readdir(root, { withFileTypes: true }).catch((error: unknown) => {
    if (errorCode(error, "ENOENT")) return []
    throw error
  })
  return (
    await Promise.all(
      directories
        .filter((item) => item.isDirectory() && /^[a-f0-9]{64}$/.test(item.name))
        .map(async (item) => {
          const path = join(root, item.name, "managed-launch.json")
          try {
            const receipt = launch.parse(JSON.parse(await readFile(path, "utf8")))
            return receipt.repository === repository ? [{ path, ...receipt }] : []
          } catch (error) {
            if (errorCode(error, "ENOENT")) return []
            throw error
          }
        }),
    )
  ).flat()
}

function eventKey(hook: Hook) {
  switch (hook.hook_event_name) {
    case "SessionStart":
    case "SessionEnd":
      return hook.hook_event_name
    case "PreToolUse":
    case "PostToolUse":
      return hook.turn_id && typeof hook["tool_use_id"] === "string"
        ? JSON.stringify([hook.hook_event_name, hook.turn_id, hook["tool_use_id"]])
        : undefined
    case "UserPromptSubmit":
    case "Stop":
      return hook.turn_id && JSON.stringify([hook.hook_event_name, hook.turn_id])
  }
}

export async function recordManagedHook(
  hook: Hook,
  policy: ResolvedOmoAtomicPolicy,
  nonce = process.env["OMO_ATOMIC_MEMBER_LAUNCH"],
) {
  if (
    !nonce ||
    !policy.authorized ||
    !policy.settings.recording.enabled ||
    policy.settings.recording.owner === "external"
  )
    return
  const receipt = await readLaunchReceipt(hook.session_id)
  if (
    !receipt ||
    receipt.nonce !== nonce ||
    receipt.session !== hook.session_id ||
    receipt.cwd !== (await realpath(hook.cwd))
  )
    return

  return withSession(hook.session_id, async () => {
    const current = await readLaunchReceipt(hook.session_id)
    const key = eventKey(hook)
    if (
      !key ||
      current?.nonce !== nonce ||
      current.pending ||
      current.seen.includes(key) ||
      current.seen.length >= 4096 ||
      current.seen.includes("SessionEnd")
    )
      return
    if (hook.hook_event_name !== "SessionStart" && !current.seen.includes("SessionStart")) return
    const probe = await probeCodexAtomic(current.repository, policy)
    if (probe.kind !== "ready" || !probe.capabilities.recording || probe.hookInstalledAgents.includes("codex")) return
    const service = await createAtomicWorkspaceService({
      authorization: probe,
      home: homedir(),
      recorderHealthy: ({ cwd, sessionId }) =>
        checkAtomicRecordingHealth(probe.client, { cwd, sessionId, agent: "codex" }),
      invalidateContext: () => undefined,
      warn: () => undefined,
    })
    const descriptor = await service.load(current.workspace)
    if (
      descriptor.sandbox_dir !== current.cwd ||
      descriptor.repository_root !== current.repository ||
      descriptor.phase !== "running" ||
      descriptor.executor !== "codex"
    )
      return
    const timeoutMs = policy.settings.recording.timeout_ms
    const deadline = performance.now() + timeoutMs
    const path = receiptPath(hook.session_id)
    await writePrivate(path, JSON.stringify({ ...current, pending: key }))
    const release = await service.acquireRecordingLock({
      checkout: current.cwd,
      timeoutMs,
      signal: AbortSignal.timeout(timeoutMs),
    })
    try {
      const remaining = Math.floor(deadline - performance.now())
      if (remaining <= 0) {
        throw new AtomicError("lock_timeout", { operation: "Codex recording lock", sideEffectsPossible: false })
      }
      await probe.client.dispatchHook({
        agent: "codex",
        verb: eventVerbs[hook.hook_event_name],
        payload: hook,
        cwd: current.cwd,
        timeoutMs: remaining,
      })
      await writePrivate(
        path,
        JSON.stringify({
          ...current,
          seen: [...current.seen, key],
          ...(hook.hook_event_name === "Stop" ? { stoppedTurn: hook.turn_id } : {}),
        }),
      )
      return true
    } finally {
      release()
    }
  })
}
