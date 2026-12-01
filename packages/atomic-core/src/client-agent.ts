import * as z from "zod"
import {
  type AtomicAgentStatus,
  type AtomicFileSnapshot,
  type AtomicHookAgent,
  type AtomicHookVerb,
  type AtomicLifecycleStatus,
  type AtomicSessionFork,
  type AtomicSessionLedger,
  type AtomicAttestSummary,
  AtomicSessionLedgerSchema,
  atomicHookRunsInForeground,
  parseJsonContract,
  parseAtomicAttestSummary,
} from "./contracts"
import type { AtomicCallOptions, AtomicRunner } from "./client-runner"
import type { AtomicContracts } from "./contracts/families"
import { AtomicError } from "./errors"

export type AtomicHookDispatch<A extends AtomicHookAgent> = AtomicCallOptions & {
  readonly agent: A
  readonly verb: AtomicHookVerb<A>
  readonly payload: Readonly<Record<string, unknown>>
  readonly timeoutMs: number
}

export type AtomicAgentOperations = {
  agentStatus(call: AtomicCallOptions): Promise<AtomicAgentStatus>
  agentRepairVerify(call: AtomicCallOptions & { readonly sessionId: string }): Promise<void>
  sessionShow(call: AtomicCallOptions & { readonly sessionId: string }): Promise<AtomicSessionLedger>
  sessionFork(
    call: AtomicCallOptions & {
      readonly parentSessionId: string
      readonly childSessionId: string
      readonly atTurn: number
    },
  ): Promise<AtomicSessionFork>
  attestSummary(
    call: AtomicCallOptions & { readonly view: string; readonly pending?: string },
  ): Promise<AtomicAttestSummary>
  lifecycleStatus(call: AtomicCallOptions): Promise<AtomicLifecycleStatus>
  recordingSession(call: AtomicCallOptions & { readonly sessionId: string }): Promise<string>
  openCodeFileSnapshot(call: AtomicCallOptions & { readonly sessionId: string }): Promise<AtomicFileSnapshot>
  dispatchHook<A extends AtomicHookAgent>(call: AtomicHookDispatch<A>): Promise<void>
}

const SessionLedger = z.tuple([z.object({ session_id: z.string().min(1) }), z.array(z.unknown())])

export function createAgentOperations(run: AtomicRunner, contracts: AtomicContracts): AtomicAgentOperations {
  return {
    async agentStatus(call) {
      const stdout = await run(
        { operation: "agent status", args: ["agent", "status", "--json"], mutation: false },
        call,
      )
      return parseJsonContract(contracts.agentStatus, stdout, {
        operation: "agent status",
        sideEffectsPossible: false,
      })
    },
    async agentRepairVerify(call) {
      await run(
        {
          operation: "agent repair verify",
          args: ["agent", "repair", "--verify-only", "--", call.sessionId],
          mutation: false,
        },
        call,
      )
    },
    async sessionShow(call) {
      const args = ["session", "show", "--json", "--", call.sessionId]
      const stdout = await run({ operation: "session show", args, mutation: false }, call)
      return parseJsonContract(AtomicSessionLedgerSchema, stdout, {
        operation: "session show",
        sideEffectsPossible: false,
      })
    },
    async sessionFork(call) {
      if (
        call.parentSessionId.trim().length === 0 ||
        call.childSessionId.trim().length === 0 ||
        !Number.isSafeInteger(call.atTurn) ||
        call.atTurn < 0
      ) {
        throw new AtomicError("invalid_input", {
          operation: "session fork",
          sideEffectsPossible: false,
          message:
            "atomic session fork requires non-empty parentSessionId, childSessionId, and non-negative integer atTurn",
        })
      }
      const stdout = await run(
        {
          operation: "session fork",
          args: [
            "session",
            "fork",
            "--no-color",
            `--at-turn=${call.atTurn}`,
            `--child=${call.childSessionId}`,
            "--",
            call.parentSessionId,
          ],
          mutation: true,
          capability: "session_fork",
        },
        call,
      )
      return contracts.parseAtomicSessionFork(stdout)
    },
    async attestSummary(call) {
      const pending = call.pending === undefined ? [] : [`--pending=${call.pending}`]
      const args = ["agent", "attest", "--summary", "--no-color", `--view=${call.view}`, ...pending]
      const stdout = await run({ operation: "agent attest summary", args, mutation: false }, call)
      return parseAtomicAttestSummary(stdout)
    },
    async lifecycleStatus(call) {
      const args = ["agent", "lifecycle", "status", "--json"]
      const stdout = await run({ operation: "agent lifecycle status", args, mutation: false }, call)
      return parseJsonContract(contracts.lifecycleStatus, stdout, {
        operation: "agent lifecycle status",
        sideEffectsPossible: false,
      })
    },
    async recordingSession(call) {
      const operation = "session show"
      const args = ["session", "show", "--json", "--", call.sessionId]
      const stdout = await run({ operation, args, mutation: false }, call)
      const [session] = parseJsonContract(SessionLedger, stdout, { operation, sideEffectsPossible: false })
      return session.session_id
    },
    async openCodeFileSnapshot(call) {
      const operation = "agent hooks opencode file-snapshot"
      const stdout = await run(
        {
          operation,
          args: ["agent", "hooks", "opencode", "file-snapshot"],
          mutation: false,
          capability: "explicit_files_v1_opencode",
          stdin: JSON.stringify({ cwd: call.cwd, session_id: call.sessionId }),
        },
        call,
      )
      return parseJsonContract(contracts.fileSnapshot, stdout, { operation, sideEffectsPossible: false })
    },
    async dispatchHook(call) {
      const foreground = atomicHookRunsInForeground(call.agent, call.verb) ? ["--foreground"] : []
      const command = {
        operation: `agent hooks ${call.agent} ${call.verb}`,
        args: ["agent", "hooks", call.agent, call.verb, ...foreground],
        mutation: true,
        capability: `hook:${call.agent}:${call.verb}`,
        timeoutMs: call.timeoutMs,
        stdin: JSON.stringify(call.payload),
      } as const
      await run(command, call)
    },
  }
}
