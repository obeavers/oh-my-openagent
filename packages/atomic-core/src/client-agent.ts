import {
  type AtomicAgentStatus,
  AtomicAgentStatusSchema,
  type AtomicHookAgent,
  type AtomicHookVerb,
  type AtomicLifecycleStatus,
  type AtomicSessionLedger,
  type AtomicAttestSummary,
  AtomicLifecycleStatusSchema,
  AtomicSessionLedgerSchema,
  atomicHookRunsInForeground,
  parseJsonContract,
  parseAtomicAttestSummary,
} from "./contracts"
import type { AtomicCallOptions, AtomicRunner } from "./client-runner"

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
  attestSummary(
    call: AtomicCallOptions & { readonly view: string; readonly pending?: string },
  ): Promise<AtomicAttestSummary>
  lifecycleStatus(call: AtomicCallOptions): Promise<AtomicLifecycleStatus>
  dispatchHook<A extends AtomicHookAgent>(call: AtomicHookDispatch<A>): Promise<void>
}

export function createAgentOperations(run: AtomicRunner): AtomicAgentOperations {
  return {
    async agentStatus(call) {
      const stdout = await run(
        { operation: "agent status", args: ["agent", "status", "--json"], mutation: false },
        call,
      )
      return parseJsonContract(AtomicAgentStatusSchema, stdout, {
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
    async attestSummary(call) {
      const pending = call.pending === undefined ? [] : [`--pending=${call.pending}`]
      const args = ["agent", "attest", "--summary", "--no-color", `--view=${call.view}`, ...pending]
      const stdout = await run({ operation: "agent attest summary", args, mutation: false }, call)
      return parseAtomicAttestSummary(stdout)
    },
    async lifecycleStatus(call) {
      const args = ["agent", "lifecycle", "status", "--json"]
      const stdout = await run({ operation: "agent lifecycle status", args, mutation: false }, call)
      return parseJsonContract(AtomicLifecycleStatusSchema, stdout, {
        operation: "agent lifecycle status",
        sideEffectsPossible: false,
      })
    },
    async dispatchHook(call) {
      const foreground = atomicHookRunsInForeground(call.agent, call.verb) ? ["--foreground"] : []
      const command = {
        operation: `agent hooks ${call.agent} ${call.verb}`,
        args: ["agent", "hooks", call.agent, call.verb, ...foreground],
        mutation: true,
        timeoutMs: call.timeoutMs,
        stdin: JSON.stringify(call.payload),
      }
      await run(command, call)
    },
  }
}
