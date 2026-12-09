#!/usr/bin/env node

import { homedir } from "node:os"
import { isAbsolute } from "node:path"
import * as z from "zod"
import {
  AtomicCompletionBlocked,
  AtomicError,
  atomicOperationInputs,
  atomicOperationMutates,
  parseAtomicGitBridgeInput,
  runAtomicGitBridge,
  spawnAtomicProcess,
} from "../../../../../atomic-core/src/index"
import { isCliEntry } from "../../../scripts/entry-guard.mjs"
import { readCodexAtomicPolicy } from "../../../shared/src/config-loader"
import { codexAtomicDistillInput } from "./distill"
import { executeAtomicDistill, executeAtomicTool, runAtomicHook } from "./runtime"
import { runAtomicBrokerCli } from "../../../../../atomic-broker/src/index"
import { codexAtomicEnvironment, codexBackendInvocation } from "./runtime-probe"
import { recordManagedHook } from "./managed-recording"
import { runWorkspace } from "./workspace-operation"
import { approveCodexCompletionOverride, parseCodexCompletionOverrideInput } from "./completion-override"
import { logCodexHookError } from "./hook-error-log"
import { completeLoopIntent, kickoffLoopIntent } from "./loop-intent"
import { filterSqliteExperimentalWarning, supportsAtomicSqlite, unsupportedNodeError } from "./node-runtime"

const hookEvents = {
  "session-start": "SessionStart",
  "user-prompt-submit": "UserPromptSubmit",
  "pre-tool-use": "PreToolUse",
  "post-tool-use": "PostToolUse",
  "post-compact": "PostCompact",
  stop: "Stop",
  "session-end": "SessionEnd",
} as const
const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[\da-zA-Z_-]+$/)
const hookInput = z.looseObject({
  session_id: id,
  cwd: z.string().refine((value) => isAbsolute(value) && !value.includes("\0")),
  hook_event_name: z.enum(hookEvents),
  source: z.string().optional(),
  turn_id: z.string().min(1).max(256).optional(),
  prompt: z.string().optional(),
  tool_name: z.string().max(128).optional(),
  tool_input: z.unknown().optional(),
})
const loopKickoff = z.strictObject({ title: z.string().min(1).max(512) })
const loopComplete = z.strictObject({ intent: z.string().min(1).max(256) })
const MAX_INPUT_BYTES = 256 * 1024

function invalidInput(): AtomicError {
  return new AtomicError("invalid_input", { operation: "Codex component", sideEffectsPossible: false })
}

function publicError({ code, operation, retryable, sideEffectsPossible, recovery }: AtomicError) {
  return { code, operation, retryable, sideEffectsPossible, recovery }
}

function workspaceAllocated(descriptor: unknown) {
  const ack = process.stdin[Symbol.asyncIterator]()
  return (async () => {
    process.stdout.write(`${JSON.stringify({ allocation: descriptor })}\n`)
    const result = await ack.next()
    if (result.done || String(result.value).trim() !== "persisted") throw invalidInput()
    process.stdin.pause()
  })()
}

function loopCommit() {
  const ack = process.stdin[Symbol.asyncIterator]()
  return async () => {
    process.stdout.write(`${JSON.stringify({ commit: true })}\n`)
    const result = await ack.next()
    if (result.done || String(result.value).trim() !== "committed") throw invalidInput()
    process.stdin.pause()
  }
}

async function readJson(inline?: string): Promise<unknown> {
  if (inline !== undefined) {
    if (Buffer.byteLength(inline, "utf8") > MAX_INPUT_BYTES) throw invalidInput()
    return JSON.parse(inline)
  }
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of process.stdin) {
    if (!Buffer.isBuffer(chunk)) throw invalidInput()
    bytes += chunk.length
    if (bytes > MAX_INPUT_BYTES) throw invalidInput()
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"))
}

/** @public Entry used by the packaged skill launcher through dist/cli.js. */
export async function main(args: readonly string[]): Promise<void> {
  const [command, name, scope, sessionId, inputFlag, inline, ...extra] = args
  filterSqliteExperimentalWarning()
  const backend = codexBackendInvocation()
  try {
    if (command === "broker") {
      const repository = args.find((arg) => arg.startsWith("--repository="))?.slice(13)
      if (!repository || !isAbsolute(repository)) throw invalidInput()
      const profile = args.find((arg) => arg.startsWith("--profile="))?.slice(10)
      const policy = readCodexAtomicPolicy({ cwd: repository, profile })
      if (!policy.authorized || !policy.settings.enabled || !supportsAtomicSqlite()) return
      const binaryPath = args.find((arg) => arg.startsWith("--binary-path="))?.slice(14)
      if (binaryPath !== policy.settings.binary_path) throw invalidInput()
      await runAtomicBrokerCli(args.slice(1), process.env)
      return
    }
    if (command === "hook") {
      const event = Object.entries(hookEvents).find(([key]) => name === key)?.[1]
      if (!event || args.length !== 2) return
      const parsed = hookInput.safeParse(await readJson())
      if (!parsed.success || parsed.data.hook_event_name !== event) return
      const policy = readCodexAtomicPolicy({ cwd: parsed.data.cwd })
      if (!policy.authorized || !policy.settings.enabled) return
      if (!supportsAtomicSqlite()) {
        process.stderr.write(`[atomic] ${unsupportedNodeError().message}\n`)
        return
      }
      const recording =
        parsed.data.hook_event_name === "PostCompact"
          ? undefined
          : await recordManagedHook({ ...parsed.data, hook_event_name: parsed.data.hook_event_name }, policy, backend)
      const output = await runAtomicHook(parsed.data, policy, backend, recording === true)
      if (output) process.stdout.write(output)
      return
    }
    if (command === "workspace") {
      if (name !== "--input-json" || scope === undefined || args.length !== 3) throw invalidInput()
      const result = await runWorkspace(await readJson(scope), workspaceAllocated, backend)
      process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`)
      return
    }
    if (command === "loop") {
      const session = id.safeParse(sessionId)
      if (
        (name !== "kickoff" && name !== "complete") ||
        scope !== "--session-id" ||
        !session.success ||
        inputFlag !== "--input-json" ||
        inline === undefined ||
        extra.length > 0
      )
        throw invalidInput()
      const policy = readCodexAtomicPolicy()
      const active = policy.authorized && policy.settings.enabled && supportsAtomicSqlite()
      const loop = { sessionId: session.data, policy, backend }
      if (name === "kickoff") {
        const input = loopKickoff.safeParse(await readJson(inline))
        if (!input.success) throw invalidInput()
        const intent = active ? await kickoffLoopIntent({ ...loop, title: input.data.title }) : undefined
        process.stdout.write(`${JSON.stringify({ ok: true, result: { intent: intent ?? null } })}\n`)
        return
      }
      const input = loopComplete.safeParse(await readJson(inline))
      if (!input.success) throw invalidInput()
      const commit = loopCommit()
      if (active) await completeLoopIntent({ ...loop, intent: input.data.intent, commit })
      else await commit()
      process.stdout.write(`${JSON.stringify({ ok: true, result: null })}\n`)
      return
    }
    if (command === "completion-override") {
      if (name !== "--session-id" || extra.length > 0) throw invalidInput()
      const session = id.safeParse(scope)
      if (!session.success) throw invalidInput()
      let rawOverride: unknown
      if (sessionId === undefined) {
        rawOverride = await readJson()
      } else if (sessionId === "--input-json" && inputFlag !== undefined && inline === undefined) {
        rawOverride = await readJson(inputFlag)
      } else if (sessionId !== "--input-json" && inputFlag !== undefined && inline === undefined) {
        rawOverride = `${sessionId} ${inputFlag}`
      } else {
        throw invalidInput()
      }
      if (!supportsAtomicSqlite()) throw unsupportedNodeError()
      const parsedOverride = parseCodexCompletionOverrideInput(rawOverride)
      const result = await approveCodexCompletionOverride({
        sessionId: session.data,
        intent: parsedOverride.intent,
        revision: parsedOverride.revision,
        policy: readCodexAtomicPolicy(),
        backend,
      })
      process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`)
      return
    }
    if (
      command !== "tool" ||
      scope !== "--session-id" ||
      extra.length > 0 ||
      (inputFlag !== undefined && (inputFlag !== "--input-json" || inline === undefined))
    )
      throw invalidInput()
    const session = id.safeParse(sessionId)
    if (!session.success) throw invalidInput()
    if (name === "atomic_git_bridge") {
      if (!supportsAtomicSqlite()) throw unsupportedNodeError()
      const policy = readCodexAtomicPolicy()
      if (!policy.authorized || !policy.settings.enabled || !policy.settings.git_bridge.enabled) {
        throw new AtomicError("unauthorized", { operation: "atomic_git_bridge", sideEffectsPossible: false })
      }
      const parsed = parseAtomicGitBridgeInput(await readJson(inline))
      const result = await runAtomicGitBridge(
        {
          cwd: process.cwd(),
          home: homedir(),
          policy: { settings: policy.settings, authorized: true },
          environment: codexAtomicEnvironment(),
          platform: process.platform,
          spawn: spawnAtomicProcess,
        },
        parsed,
      )
      process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`)
      return
    }
    if (name === "atomic_distill") {
      if (!supportsAtomicSqlite()) throw unsupportedNodeError()
      const parsed = codexAtomicDistillInput.safeParse(await readJson(inline))
      if (!parsed.success) throw invalidInput()
      const result = await executeAtomicDistill({
        backend,
        sessionId: session.data,
        args: parsed.data,
        policy: readCodexAtomicPolicy(),
      })
      process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`)
      return
    }
    const entry = Object.entries(atomicOperationInputs).find(([key]) => key === name)
    if (!entry) throw invalidInput()
    if (!supportsAtomicSqlite()) throw unsupportedNodeError()
    const [tool, schema] = entry
    const parsed = schema.safeParse(await readJson(inline))
    if (!parsed.success) throw invalidInput()
    const mutation = atomicOperationMutates(tool, parsed.data)
    const result = await executeAtomicTool({
      backend,
      sessionId: session.data,
      tool,
      args: parsed.data,
      mutation,
      policy: readCodexAtomicPolicy(),
    })
    process.stdout.write(
      `${JSON.stringify({ ok: true, result: result ?? null }, (_key, value: unknown) =>
        value instanceof AtomicError ? publicError(value) : value,
      )}\n`,
    )
  } catch (error) {
    if (command === "broker") throw error
    if (command === "hook") {
      await logCodexHookError(name ?? "unknown", error)
      return
    }
    if (error instanceof AtomicCompletionBlocked) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, error: { code: "completion_blocked", message: error.message } })}\n`,
      )
      process.exitCode = 1
      return
    }
    const failure =
      error instanceof AtomicError
        ? error
        : error instanceof SyntaxError
          ? invalidInput()
          : new AtomicError("command_failed", { operation: "Codex component", sideEffectsPossible: true })
    const evidence = failure.code === "evidence_view_drift" || failure.code === "evidence_artifact_drift"
    const details =
      command === "workspace" ||
      command === "loop" ||
      command === "completion-override" ||
      evidence ||
      failure.code === "unsupported_capability" ||
      failure.code === "span_migration_required"
        ? { message: failure.message }
        : {}
    process.stdout.write(`${JSON.stringify({ ok: false, error: { ...publicError(failure), ...details } })}\n`)
    process.exitCode = 1
  } finally {
    await backend.close()
  }
}

if (isCliEntry(import.meta.url)) await main(process.argv.slice(2))
