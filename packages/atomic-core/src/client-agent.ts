import * as z from "zod"
import {
  type AtomicAgentStatus,
  AtomicAgentStatusSchema,
  type AtomicHookAgent,
  type AtomicHookVerb,
  type AtomicLifecycleStatus,
  AtomicLifecycleStatusSchema,
  atomicHookRunsInForeground,
  parseJsonContract,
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
  lifecycleStatus(call: AtomicCallOptions): Promise<AtomicLifecycleStatus>
  recordingSession(call: AtomicCallOptions & { readonly sessionId: string }): Promise<string>
  dispatchHook<A extends AtomicHookAgent>(call: AtomicHookDispatch<A>): Promise<void>
}

const SessionLedger = z.tuple([z.object({ session_id: z.string().min(1) }), z.array(z.unknown())])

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
    async lifecycleStatus(call) {
      const args = ["agent", "lifecycle", "status", "--json"]
      const stdout = await run({ operation: "agent lifecycle status", args, mutation: false }, call)
      return parseJsonContract(AtomicLifecycleStatusSchema, stdout, {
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
