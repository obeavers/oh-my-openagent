import * as z from "zod"
import { isAbsolute } from "node:path"
import { ATOMIC_HOOK_VERBS, ATOMIC_ERROR_CODES } from "@oh-my-opencode/atomic-core"
import { OmoAtomicBrokerTransportSchema, OmoAtomicSettingsSchema } from "@oh-my-opencode/omo-config-core"
import { WireError } from "./wire-error"
export const ATOMIC_BROKER_PROTOCOL_VERSION = 1,
  MAX_FRAME_BYTES = 8 * 1024 * 1024
const cwd = z.string().refine(isAbsolute),
  key = z.string().min(1),
  budget = z.number().int().nonnegative().max(600_000)
export const Session = z.object({
  sessionId: key,
  generation: z.number().int().nonnegative(),
  agent: z.enum(["opencode", "pi", "codex"]),
  cwd,
  checkout: cwd,
  repository: cwd,
  owner: z.enum(["omo", "external", "conflict", "unavailable"]),
  timeoutMs: budget.positive(),
  lifecycleRunId: z.string().optional(),
  sessionAlreadyStarted: z.boolean().optional(),
})
const payload = {
  payload: z.record(z.string(), z.unknown()),
  turnId: key.optional(),
  toolCallId: key.optional(),
  synthetic: z.boolean().optional(),
  settleUntracked: z.array(z.string()).readonly().optional(),
  internal: z.boolean().optional(),
}
export const Event = z.discriminatedUnion("agent", [
  z.object({ ...payload, agent: z.literal("pi"), verb: z.enum(ATOMIC_HOOK_VERBS.pi) }),
  z.object({ ...payload, agent: z.literal("opencode"), verb: z.enum(ATOMIC_HOOK_VERBS.opencode) }),
  z.object({ ...payload, agent: z.literal("codex"), verb: z.enum(ATOMIC_HOOK_VERBS.codex) }),
])
export const RecordParams = z
  .object({ session: Session, event: Event, eventId: key })
  .refine((p) => p.session.agent === p.event.agent && p.session.sessionId === p.event.payload.session_id)
export const Admission = z.enum(["ignored", "queued", "incomplete", "degraded"]),
  Correlation = z.enum(["complete", "incomplete", "degraded"])
export const Scope = z.object({
  repository: cwd,
  view: key,
  state: z.string(),
  clean: z.boolean(),
  needsReindex: z.boolean(),
})
const Snapshot = z.object({
  executable: key,
  version: z.object({ major: z.number(), minor: z.number(), patch: z.number(), text: key }),
  compatibility: z.enum(["supported", "degraded"]),
  repositoryRoot: cwd,
  identity: z.enum(["present", "missing"]),
  capabilities: z.object({ mutations: z.boolean(), recording: z.boolean() }),
  hookInstalledAgents: z.array(key),
})
export const Probe = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ready"), snapshot: Snapshot }),
  z.object({ kind: z.literal("unavailable"), error: WireError }),
])
export const Receipt = z.object({
  pending: z.number(),
  blocked: z.boolean(),
  started: z.boolean(),
  ended: z.boolean(),
  turnOpen: z.boolean(),
  correlation: Correlation,
  ackedVerbs: z.array(key),
  lastStoppedTurnId: key.optional(),
  failure: z.enum(ATOMIC_ERROR_CODES).optional(),
})
export const Health = z.object({
  healthy: z.boolean(),
  broker: z.enum(["ok", "unreachable", "journal_corrupt", "journal_unavailable"]),
  lane: z
    .object({ blocked: z.boolean(), failingVerbs: z.array(key), lastError: z.enum(ATOMIC_ERROR_CODES).optional() })
    .optional(),
  atomic: z.object({ failingVerbs: z.array(key) }).optional(),
  journal: z.object({
    queued: z.number(),
    inFlight: z.number(),
    parked: z.number(),
    abandoned: z.number(),
    refused: z.number(),
  }),
})
export type AtomicRecorderHealth = z.infer<typeof Health>
export const ContextParams = z.object({
  cwd,
  sessionId: key,
  intentId: key.optional(),
  query: z.string().optional(),
  role: z.string().optional(),
  files: z.array(z.string()),
  limit: budget.optional(),
  budgetChars: budget.optional(),
  policy: OmoAtomicSettingsSchema.shape.context,
  tiers: z.array(z.literal("vault-v1")),
})
export const ContextReply = z.object({
  reference: z.string().optional(),
  selectedMemoryIds: z.array(key).optional(),
  stale: z.boolean(),
  diagnostic: z.enum([...ATOMIC_ERROR_CODES, "empty_context", "stale_index"]).optional(),
  cacheKey: key,
  cache: z.enum(["hit", "miss"]),
})
const ActiveBrokerTransportSchema = z.enum(["cli", "reactor", "napi"])
const TransportSelection = z.object({
  requested: OmoAtomicBrokerTransportSchema,
  active: ActiveBrokerTransportSchema,
  reason: z.string().optional(),
  detail: z.string().optional(),
  environment: z.record(z.string(), z.string()).optional(),
})
export type AtomicTransportSelection = z.infer<typeof TransportSelection>
export const Ping = z.object({
  pid: z.number().int().positive(),
  nonce: key,
  startedAt: key,
  endpoint: z.object({
    kind: z.enum(["unix", "windows", "missing"]),
    path: key,
    dev: z.number().optional(),
    ino: z.number().optional(),
  }),
  broker: z.object({
    protocol: z.object({ min: z.number(), max: z.number() }),
    version: key,
    repository: cwd,
    transport: TransportSelection.optional(),
  }),
})
const command = z.object({
  operation: key,
  args: z.array(z.string()),
  mutation: z.boolean(),
  stdin: z.string().optional(),
  timeoutMs: budget.optional(),
  outputLimitBytes: z
    .number()
    .int()
    .positive()
    .max(2 * 1024 * 1024)
    .optional(),
  acceptedExitCodes: z.array(z.number().int().min(0).max(255)).max(16).optional(),
})
function method<M extends string, P extends z.ZodType>(name: M, params: P) {
  return z.object({
    jsonrpc: z.literal("2.0"),
    method: z.literal(name),
    params,
    id: z.union([z.string(), z.number()]).optional(),
  })
}
export const Request = z.discriminatedUnion("method", [
  method("omo/ping", z.object({})),
  method("omo/retire", z.object({})),
  method("$/cancelRequest", z.object({ id: z.union([z.string(), z.number()]) })),
  method("atomic/run.inspect", z.object({ workspace: z.string().regex(/^atomic-[0-9a-f]{32}$/) })),
  method("atomic/run.integrate", z.object({ workspace: z.string().regex(/^atomic-[0-9a-f]{32}$/) })),
  method("atomic/exec", z.object({ cwd, command })),
  method("atomic/probe", z.object({ cwd, refresh: z.boolean().optional() })),
  method("atomic/scope", z.object({ cwd })),
  method("atomic/context", ContextParams),
  method("atomic/context.invalidate", z.object({ repository: cwd })),
  method("atomic/record", RecordParams),
  method("atomic/record.settle", z.object({ cwd, sessionId: key, untracked: z.array(key) })),
  method("atomic/record.flush", z.object({ sessionId: key, generation: z.number().int(), timeoutMs: budget })),
  method("atomic/health", z.object({ sessionId: key.optional() })),
])
export type BrokerRequest = z.infer<typeof Request>
