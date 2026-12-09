import * as z from "zod"
import { AtomicError } from "../errors"

export const ATOMIC_HOOK_VERBS = {
  codex: ["session-start", "user-prompt-submit", "pre-tool", "post-tool", "stop", "session-end"],
  pi: ["session-start", "user-prompt", "before-tool", "after-tool", "stop", "session-end"],
  opencode: ["session-start", "user-prompt", "before-tool", "after-tool", "stop", "session-end"],
} as const

export type AtomicHookAgent = keyof typeof ATOMIC_HOOK_VERBS
export type AtomicHookVerb<A extends AtomicHookAgent> = (typeof ATOMIC_HOOK_VERBS)[A][number]

/** As Atomic's own integrations ship: every OpenCode verb and the Codex stop verb run with --foreground. */
export function atomicHookRunsInForeground(agent: AtomicHookAgent, verb: string): boolean {
  switch (agent) {
    case "opencode":
      return true
    case "codex":
      return verb === "stop"
    case "pi":
      return false
    default: {
      const unreachable: never = agent
      return unreachable
    }
  }
}

export const AtomicAgentStatusSchema = z.object({
  agents: z.array(
    z.object({ name: z.string(), display_name: z.string(), detected: z.boolean(), hooks_installed: z.boolean() }),
  ),
  sessions: z.array(
    z.looseObject({
      session_id: z.string(),
      agent_display_name: z.string(),
      active: z.boolean(),
      view: z.string().optional(),
    }),
  ),
  totals: z.object({ sessions: z.number(), turns: z.number(), files_touched: z.number() }),
  hook_health: z
    .array(
      z.looseObject({
        name: z.string(),
        last_fired: z.string().nullable(),
        last_error: z.string().nullable(),
        failing_verbs: z.array(z.string()).optional(),
      }),
    )
    .optional(),
  hook_sessions: z
    .array(
      z.looseObject({
        agent: z.string(),
        session_id: z.string(),
        health: z.looseObject({
          verbs: z.record(
            z.string(),
            z.looseObject({ outcome: z.string(), last_ok: z.string().nullish(), last_fired: z.string().nullish() }),
          ),
        }),
      }),
    )
    .optional(),
  silent_agents: z.array(z.string()).optional(),
})

export function atomicSessionHooksHealthy(
  status: AtomicAgentStatus,
  scope: { readonly agent: AtomicHookAgent; readonly sessionId: string; readonly view?: string },
): boolean {
  // The agent-wide rollup may include a failure from a different session.
  const ids = new Set([scope.sessionId])
  if (scope.view !== undefined) {
    for (const session of status.sessions) if (session.view === scope.view) ids.add(session.session_id)
  }
  return (status.hook_sessions ?? []).every(
    (session) =>
      session.agent !== scope.agent ||
      !ids.has(session.session_id) ||
      Object.values(session.health.verbs).every((verb) => verb.outcome === "ok"),
  )
}

export const AtomicLifecycleStatusSchema = z.object({
  active: z.boolean(),
  interrupted: z.boolean(),
  lifecycles: z.array(z.record(z.string(), z.unknown())),
  stale_lifecycles: z.array(z.record(z.string(), z.unknown())),
  turns: z.array(
    z.looseObject({
      run_id: z.string(),
      session_id: z.string(),
      turn_number: z.number().int(),
      generation: z.number().int(),
      state: z.string(),
      resumable: z.boolean(),
    }),
  ),
})

export const AtomicSessionLedgerSchema = z.tuple([
  z.looseObject({
    session_id: z.string(),
    turn_count: z.number().int().nonnegative(),
    view_name: z.string().nullable().optional(),
    parent_view: z.string().nullable().optional(),
  }),
  z.array(
    z.looseObject({
      session_id: z.string(),
      turn_number: z.number().int().nonnegative(),
      change_hashes: z.array(z.string()).default([]),
      timestamp: z.number().int().nonnegative().optional(),
      plan_id: z.string().nullable().optional(),
    }),
  ),
])

export const AtomicFileSnapshotSchema = z.object({
  scope_version: z.literal(1),
  dirty: z.array(z.string()),
  files: z.record(z.string(), z.string()),
  view: z.string(),
})
export type AtomicAgentStatus = z.infer<typeof AtomicAgentStatusSchema>
export type AtomicLifecycleStatus = z.infer<typeof AtomicLifecycleStatusSchema>
export type AtomicSessionLedger = z.infer<typeof AtomicSessionLedgerSchema>
export type AtomicFileSnapshot = z.infer<typeof AtomicFileSnapshotSchema>

export type AtomicAttestSummary = {
  readonly summary: string
  readonly pending_work?: string
  readonly ai_authored?: string
  readonly human_authored?: string
  readonly ai_sources?: string
  readonly tools?: string
}

/** Atomic 0.22.1 reports authorship, not aggregate token usage or cost. */
export function parseAtomicAttestSummary(stdout: string): AtomicAttestSummary {
  const summary = stdout.trimEnd()
  const value = (label: string) =>
    summary
      .split("\n")
      .find((line) => line.startsWith(`${label}: `))
      ?.slice(label.length + 2)
  return {
    summary,
    pending_work: value("Pending work"),
    ai_authored: value("AI-authored"),
    human_authored: value("Human-authored"),
    ai_sources: value("AI sources"),
    tools: value("Tools"),
  }
}

export type AtomicSessionFork = {
  readonly parent_session_id: string
  readonly parent_manifest: string
  readonly child_session_id: string
  readonly child_manifest: string
  readonly fork_turn: number
}

const AtomicSessionForkSchema = z.object({
  parent_session_id: z.string().min(1),
  parent_manifest: z.string().min(1),
  child_session_id: z.string().min(1),
  child_manifest: z.string().min(1),
  fork_turn: z.number().int().nonnegative(),
})

export function parseAtomicSessionFork(stdout: string): AtomicSessionFork {
  const match =
    /^Forked session ([^\r\n]+)\r?\n +Parent manifest: +(\S+)\r?\n +Child session: +([^\r\n]+)\r?\n +Child manifest: +(\S+)\r?\n +Fork turn: +(\d+)$/.exec(
      stdout.trimEnd(),
    )
  const parsed = AtomicSessionForkSchema.safeParse({
    parent_session_id: match?.[1]?.trim(),
    parent_manifest: match?.[2],
    child_session_id: match?.[3]?.trim(),
    child_manifest: match?.[4],
    fork_turn: match?.[5] === undefined ? Number.NaN : Number(match[5]),
  })
  if (!parsed.success) {
    throw new AtomicError("invalid_response", {
      operation: "session fork",
      sideEffectsPossible: true,
      message: "atomic session fork output does not match the pinned contract",
    })
  }
  return parsed.data
}
