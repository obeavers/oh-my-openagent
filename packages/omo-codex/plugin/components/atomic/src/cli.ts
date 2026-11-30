#!/usr/bin/env node

import { isAbsolute } from "node:path"
import * as z from "zod"
import { AtomicError, atomicOperationInputs, atomicOperationMutates } from "../../../../../atomic-core/src/index"
import { isCliEntry } from "../../../scripts/entry-guard.mjs"
import { readCodexAtomicPolicy } from "../../../shared/src/config-loader"
import { executeAtomicTool, runAtomicHook } from "./runtime"
import { runAtomicBrokerCli } from "../../../../../atomic-broker/src/index"
import { codexBackendInvocation } from "./runtime-probe"
import { recordManagedHook } from "./managed-recording"
import { runWorkspace } from "./workspace-operation"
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
    if (
      command !== "tool" ||
      scope !== "--session-id" ||
      extra.length > 0 ||
      (inputFlag !== undefined && (inputFlag !== "--input-json" || inline === undefined))
    )
      throw invalidInput()
    const session = id.safeParse(sessionId)
    const entry = Object.entries(atomicOperationInputs).find(([key]) => key === name)
    if (!session.success || !entry) throw invalidInput()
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
    if (command === "hook") return
    const failure =
      error instanceof AtomicError
        ? error
        : error instanceof SyntaxError
          ? invalidInput()
          : new AtomicError("command_failed", { operation: "Codex component", sideEffectsPossible: true })
    const evidence = failure.code === "evidence_view_drift" || failure.code === "evidence_artifact_drift"
    const details =
      command === "workspace" || evidence || failure.code === "unsupported_capability"
        ? { message: failure.message }
        : {}
    process.stdout.write(`${JSON.stringify({ ok: false, error: { ...publicError(failure), ...details } })}\n`)
    process.exitCode = 1
  } finally {
    await backend.close()
  }
}

if (isCliEntry(import.meta.url)) await main(process.argv.slice(2))
