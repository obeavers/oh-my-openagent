import { readdir, readFile, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import * as z from "zod"
import {
  resolveAtomicWorkspaceCheckout,
  type AtomicClient,
  type AtomicWorkspaceDescriptor,
} from "../../../../../atomic-core/src/index"
import type { ResolvedOmoAtomicPolicy } from "../../../../../omo-config-core/src/index"
import type { CodexBackendInvocation } from "./runtime-probe"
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
})
const legacyLaunch = launch.extend({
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

export async function createLaunchReceipt(binding: Launch) {
  await withSession(binding.session, async () => {
    const path = receiptPath(binding.session)
    if (await readLaunchReceipt(binding.session)) throw new Error("Recorder launch receipt already exists")
    await writePrivate(path, JSON.stringify(binding))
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

async function verifyManagedLaunchReceipt(
  sessionId: string,
  checkout: string,
  nonce: string | undefined,
): Promise<{ readonly receipt: Launch; readonly checkout: string } | undefined> {
  if (!nonce) return undefined
  const receipt = await readLaunchReceipt(sessionId)
  if (!receipt || receipt.nonce !== nonce || receipt.session !== sessionId) return undefined
  const [receiptCwd, resolvedCheckout] = await Promise.all([realpath(receipt.cwd), realpath(checkout)])
  if (receiptCwd !== resolvedCheckout) return undefined
  return { receipt, checkout: receiptCwd }
}

export async function resolveManagedSandbox(input: {
  readonly sessionId: string
  readonly checkout: string
  readonly nonce: string | undefined
  readonly client: AtomicClient
  readonly sandboxRoot?: string
  readonly home?: string
}): Promise<{ readonly receipt: Launch; readonly descriptor: AtomicWorkspaceDescriptor } | undefined> {
  const verified = await verifyManagedLaunchReceipt(input.sessionId, input.checkout, input.nonce)
  if (!verified) return undefined
  const descriptor = await resolveAtomicWorkspaceCheckout({
    home: input.home ?? homedir(),
    client: input.client,
    checkout: verified.checkout,
    sandboxRoot: input.sandboxRoot,
  })
  if (
    !descriptor ||
    descriptor.workspace_id !== verified.receipt.workspace ||
    descriptor.repository_root !== verified.receipt.repository ||
    descriptor.sandbox_dir !== verified.checkout ||
    descriptor.executor !== "codex"
  )
    return undefined
  return { receipt: verified.receipt, descriptor }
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
            const bytes: unknown = JSON.parse(await readFile(path, "utf8"))
            if (launch.safeParse(bytes).success) return []
            const receipt = legacyLaunch.parse(bytes)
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
  invocation: CodexBackendInvocation,
  nonce = process.env["OMO_ATOMIC_MEMBER_LAUNCH"],
) {
  if (!policy.authorized || !policy.settings.recording.enabled || policy.settings.recording.owner === "external") return
  if (!nonce) {
    if (policy.settings.recording.owner !== "omo") return
    const key = eventKey(hook)
    if (!key) return
    const cwd = await realpath(hook.cwd)
    const backend = await invocation.get(cwd, policy)
    const probe = backend.probe
    if (
      backend.mode !== "broker" ||
      !backend.recording ||
      probe.kind !== "ready" ||
      !probe.capabilities.recording ||
      probe.identity !== "present" ||
      probe.hookInstalledAgents.includes("codex")
    )
      return
    const admission = await backend.recording.record(
      {
        agent: "codex",
        owner: "omo",
        sessionId: hook.session_id,
        generation: 1,
        cwd,
        checkout: probe.repositoryRoot,
        repository: probe.repositoryRoot,
        timeoutMs: policy.settings.recording.timeout_ms,
      },
      {
        agent: "codex",
        verb: eventVerbs[hook.hook_event_name],
        payload: hook,
        turnId: hook.turn_id,
        toolCallId: typeof hook["tool_use_id"] === "string" ? hook["tool_use_id"] : undefined,
      },
      JSON.stringify([hook.session_id, key]),
    )
    return admission === "queued" || admission === "incomplete"
  }
  const verified = await verifyManagedLaunchReceipt(hook.session_id, hook.cwd, nonce)
  if (!verified) return
  const { receipt } = verified

  const key = eventKey(hook)
  if (!key) return
  const backend = await invocation.get(receipt.repository, policy)
  const probe = backend.probe
  if (
    backend.mode !== "broker" ||
    !backend.recording ||
    probe.kind !== "ready" ||
    !probe.capabilities.recording ||
    probe.identity !== "present" ||
    probe.hookInstalledAgents.includes("codex")
  )
    return
  const resolved = await resolveManagedSandbox({
    sessionId: hook.session_id,
    checkout: receipt.cwd,
    nonce,
    client: probe.client,
    sandboxRoot: policy.settings.isolation.sandbox_root,
  })
  if (!resolved) return
  const { descriptor } = resolved
  const admission = await backend.recording.record(
    {
      agent: "codex",
      owner: "omo",
      sessionId: hook.session_id,
      generation: 1,
      cwd: receipt.cwd,
      checkout: receipt.cwd,
      repository: receipt.repository,
      timeoutMs: policy.settings.recording.timeout_ms,
      lifecycleRunId: descriptor.lifecycle_run_id,
    },
    {
      agent: "codex",
      verb: eventVerbs[hook.hook_event_name],
      payload: hook,
      turnId: hook.turn_id,
      toolCallId: typeof hook["tool_use_id"] === "string" ? hook["tool_use_id"] : undefined,
    },
    JSON.stringify([hook.session_id, key]),
  )
  return admission === "queued" || admission === "incomplete"
}
