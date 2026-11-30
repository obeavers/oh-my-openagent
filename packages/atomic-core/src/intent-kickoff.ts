import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { AtomicClient } from "./client"
import type { AtomicContextScope } from "./context"
import { AtomicError } from "./errors"
import type { createAtomicOperations } from "./operations"

type SessionBinding = {
  readonly operations: ReturnType<typeof createAtomicOperations>
  readonly scope: AtomicContextScope
  readonly linkVaultGoal?: boolean
  readonly save: (id: string) => Promise<void> | void
}

/** Keep completed bindings outside the checkout: draft views and child processes share the lead receipt. */
export function intentKickoffReceipts(
  harness: "opencode" | "senpi",
  repository: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  const dir = join(
    env.XDG_STATE_HOME || join(env.HOME || env.USERPROFILE || homedir(), ".local", "state"),
    "oh-my-openagent",
    "atomic",
    "kickoff",
    harness,
  )
  const pathFor = (sessionId: string) =>
    join(
      dir,
      createHash("sha256")
        .update(JSON.stringify([repository, sessionId]))
        .digest("hex"),
    )
  return {
    async read(sessionId: string) {
      try {
        return await readFile(pathFor(sessionId), "utf8")
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
        throw error
      }
    },
    async write(sessionId: string, intentId: string) {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const tmp = join(dir, randomUUID())
      try {
        await writeFile(tmp, intentId, { mode: 0o600, flag: "wx" })
        await rename(tmp, pathFor(sessionId))
      } finally {
        await rm(tmp, { force: true })
      }
    },
  }
}

/** One owner per adapter session; simultaneous tracker starts share the same mutation. */
export function createIntentKickoff(
  client: AtomicClient,
  warn: (sessionId: string, reason: string) => void,
  receipts?: ReturnType<typeof intentKickoffReceipts>,
) {
  const bindings = new Map<string, Promise<string | undefined>>()
  async function bind(sessionId: string, title: string, resolve: () => Promise<SessionBinding>) {
    const { operations, scope, save, linkVaultGoal } = await resolve()
    const prior = operations.assignedIntent()
    if (prior && (await receipts?.read(sessionId)) === prior) return prior
    const call = { cwd: scope.cwd, sessionId }
    const turn = await client.activeIntentTurn(call)
    if (!operations.assignedIntent()) {
      await operations.execute({ tool: "atomic_intent", input: { operation: "new", kind: "feature", title }, scope })
    }
    const id = operations.assignedIntent()
    if (!id)
      throw new AtomicError("operation_indeterminate", { operation: "intent assignment", sideEffectsPossible: true })
    await save(id)
    const update = (turn: number) => client.intentUpdateStatus({ ...call, id, status: "in_progress", turn })
    try {
      await update(turn)
    } catch (error) {
      if (!(
        error instanceof AtomicError &&
        error.code === "command_failed" &&
        error.operation === "intent update" &&
        /stale intent binding: active turn is [0-9]+/.test(error.diagnostic ?? "")
      ))
        throw error
      await update(await client.activeIntentTurn(call))
    }
    await receipts?.write(sessionId, id)
    if (linkVaultGoal) {
      try {
        await client.startIntentGoal({ ...call, id })
      } catch (error) {
        warn(sessionId, error instanceof AtomicError ? error.code : "unexpected_error")
      }
    }
    return id
  }
  return {
    start(sessionId: string, title: string, resolve: () => Promise<SessionBinding>) {
      const existing = bindings.get(sessionId)
      if (existing) return existing
      const binding = bind(sessionId, title, resolve).catch((error: unknown) => {
        const retryable = !(error instanceof AtomicError) || error.retryable
        if (retryable && bindings.get(sessionId) === binding) bindings.delete(sessionId)
        warn(sessionId, error instanceof AtomicError ? error.code : "unexpected_error")
        return undefined
      })
      bindings.set(sessionId, binding)
      return binding
    },
    forget(sessionId: string) {
      bindings.delete(sessionId)
    },
  }
}
