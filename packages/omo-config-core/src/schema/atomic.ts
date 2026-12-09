import { posix, win32 } from "node:path"

import * as z from "zod"

const AtomicBinaryPathSchema = z
  .string()
  .min(1)
  .refine((value) => posix.isAbsolute(value) || win32.isAbsolute(value), {
    message: "binary_path must be an absolute path to the atomic executable",
  })

const OmoAtomicContextShape = {
  /** Inject Atomic vault context into the model prompt while Atomic is active (default: true). */
  enabled: z.boolean(),
  /** Maximum number of context entries per retrieval (default: 5). */
  limit: z.number().int().min(1).max(20),
  /** Character budget of one injected context block (default: 8000). */
  budget_chars: z.number().int().min(256).max(16_000),
  /** Timeout of one context retrieval in milliseconds (default: 1000). */
  timeout_ms: z.number().int().min(100).max(5000),
  /** How long a retrieved context block is reused, in milliseconds; 0 disables the cache (default: 15000). */
  cache_ttl_ms: z.number().int().min(0).max(60_000),
}

const OmoAtomicRecordingShape = {
  /** Record agent turns into the Atomic graph while Atomic is active (default: true). */
  enabled: z.boolean(),
  /** Who records: `auto` defers to an active Atomic-installed recorder, `omo` always records, `external` never does (default: "auto"). */
  owner: z.enum(["auto", "omo", "external"]),
  /** Timeout of one recording call in milliseconds (default: 30000). */
  timeout_ms: z.number().int().min(1000).max(120_000),
}

const OmoAtomicDisplacementShape = {
  /** Suppress legacy memory recall while Atomic is active (default: true). */
  memory_recall: z.boolean(),
  /** Omit the legacy memory tool while Atomic is active (default: true). */
  memory_tool: z.boolean(),
  /** Suppress git-master guidance and attribution while Atomic is active (default: false). */
  git_master: z.boolean(),
}

/**
 * `project_only` keeps personal cross-repo memory (soul, people, agreements, preferences) in
 * memory-core and routes only repository knowledge through the Atomic vault; `all` displaces
 * every legacy memory surface while Atomic is active.
 */
const AtomicMemoryScopeSchema = z.enum(["project_only", "all"])

const OmoAtomicEnrichShape = {
  /** Run `atomic query enrich --change <HASH>` for changes OMO itself recorded (default: true). */
  enabled: z.boolean(),
  /** Quiet period after a recorded stop before one enrich call covers the burst, in milliseconds (default: 5000). */
  debounce_ms: z.number().int().min(100).max(60_000),
}

const OmoAtomicEnrichLayerSchema = z.object(OmoAtomicEnrichShape).partial().strict()
const OmoAtomicEnrichSchema = z
  .object({
    enabled: OmoAtomicEnrichShape.enabled.default(true),
    debounce_ms: OmoAtomicEnrichShape.debounce_ms.default(5000),
  })
  .strict()

const OmoAtomicIsolationIntentPolicySchema = z.enum(["require_started", "auto_kickoff"])
const OmoAtomicIsolationAuditBlockOnSchema = z.enum(["none", "critical", "high", "medium"])

const OmoAtomicIsolationAuditShape = {
  /** Run native `atomic review` audit before promoting a draft view on Atomic 0.23+ (default: true). */
  enabled: z.boolean(),
  /** Minimum finding severity that blocks automatic promotion (default: "critical"). */
  block_on: OmoAtomicIsolationAuditBlockOnSchema,
  /** Optional path to a custom JSON risk profile passed to `atomic review --risk-profile`. */
  risk_profile: z.string().min(1),
}

const OmoAtomicIsolationAuditLayerSchema = z.strictObject(OmoAtomicIsolationAuditShape).partial()
const OmoAtomicIsolationAuditSchema = z.strictObject({
  enabled: OmoAtomicIsolationAuditShape.enabled.default(true),
  block_on: OmoAtomicIsolationAuditShape.block_on.default("critical"),
  risk_profile: OmoAtomicIsolationAuditShape.risk_profile.optional(),
})

const OmoAtomicIsolationShape = {
  enabled: z.boolean(),
  teams: z.boolean(),
  tasks: z.boolean(),
  subagents: z.boolean(),
  sandbox_root: z
    .string()
    .min(1)
    .refine((value) => posix.isAbsolute(value) || win32.isAbsolute(value), {
      message: "sandbox_root must be an absolute directory path",
    }),
  timeout_ms: z.number().int().min(1000).max(600_000),
  lease_seconds: z.number().int().min(60).max(86_400),
  promotion: z.enum(["manual", "on_success"]),
  /** Policy when launching isolated work without an active intent: require_started or auto_kickoff (default: "require_started"). */
  intent_policy: OmoAtomicIsolationIntentPolicySchema,
}

export const OmoAtomicBrokerTransportSchema = z.enum(["auto", "cli", "reactor", "napi"])

const OmoAtomicBrokerShape = {
  /** How the broker reaches Atomic: `auto` prefers in-process `libatomic` when verified and falls back quietly to `cli`, `cli` spawns the executable, `reactor` routes it through the Atomic service, `napi` requires `libatomic` in process (falling back to `cli` with a reason if unavailable) (default: "auto"). */
  transport: OmoAtomicBrokerTransportSchema,
}

const OmoAtomicBrokerLayerSchema = z.strictObject(OmoAtomicBrokerShape).partial()
const OmoAtomicBrokerSchema = z.strictObject({ transport: OmoAtomicBrokerShape.transport.default("auto") })

const OmoAtomicRemoteIsolationShape = {
  enabled: z.boolean(),
  ttl_seconds: z.number().int().min(1).max(31_536_000),
  capabilities: z.array(z.string().min(1)),
}
const OmoAtomicOciIsolationShape = {
  enabled: z.boolean(),
  out_dir: z
    .string()
    .min(1)
    .refine((value) => posix.isAbsolute(value) || win32.isAbsolute(value), {
      message: "out_dir must be an absolute path",
    }),
}
const OmoAtomicRemoteIsolationSchema = z.strictObject({
  enabled: OmoAtomicRemoteIsolationShape.enabled.default(false),
  ttl_seconds: OmoAtomicRemoteIsolationShape.ttl_seconds.default(7200),
  capabilities: OmoAtomicRemoteIsolationShape.capabilities.default([]),
})
const OmoAtomicOciIsolationSchema = z.strictObject({
  enabled: OmoAtomicOciIsolationShape.enabled.default(false),
  out_dir: OmoAtomicOciIsolationShape.out_dir.optional(),
})

const OmoAtomicIsolationLayerSchema = z
  .strictObject({
    ...OmoAtomicIsolationShape,
    audit: OmoAtomicIsolationAuditLayerSchema,
    remote: z.strictObject(OmoAtomicRemoteIsolationShape).partial(),
    oci: z.strictObject(OmoAtomicOciIsolationShape).partial(),
  })
  .partial()
const OmoAtomicGitBridgeLayerSchema = z.strictObject({ enabled: z.boolean().optional() })
const OmoAtomicGitBridgeSchema = z.strictObject({ enabled: z.boolean().default(false) }).prefault({})
const OmoAtomicIsolationSchema = z.strictObject({
  enabled: OmoAtomicIsolationShape.enabled.default(true),
  teams: OmoAtomicIsolationShape.teams.default(true),
  tasks: OmoAtomicIsolationShape.tasks.default(true),
  subagents: OmoAtomicIsolationShape.subagents.default(true),
  sandbox_root: OmoAtomicIsolationShape.sandbox_root.optional(),
  timeout_ms: OmoAtomicIsolationShape.timeout_ms.default(120_000),
  lease_seconds: OmoAtomicIsolationShape.lease_seconds.default(86_400),
  promotion: OmoAtomicIsolationShape.promotion.default("manual"),
  intent_policy: OmoAtomicIsolationShape.intent_policy.default("require_started"),
  audit: OmoAtomicIsolationAuditSchema.default(() => OmoAtomicIsolationAuditSchema.parse({})),
  remote: OmoAtomicRemoteIsolationSchema.default(() => OmoAtomicRemoteIsolationSchema.parse({})),
  oci: OmoAtomicOciIsolationSchema.default(() => OmoAtomicOciIsolationSchema.parse({})),
})

const OmoAtomicDisplacementLayerSchema = z.object(OmoAtomicDisplacementShape).partial().strict()
const OmoAtomicDisplacementSchema = z
  .object({
    memory_recall: OmoAtomicDisplacementShape.memory_recall.default(true),
    memory_tool: OmoAtomicDisplacementShape.memory_tool.default(true),
    git_master: OmoAtomicDisplacementShape.git_master.default(false),
  })
  .strict()

const OmoAtomicContextSettingsLayerSchema = z.object(OmoAtomicContextShape).partial().strict()

const OmoAtomicContextSettingsSchema = z
  .object({
    enabled: OmoAtomicContextShape.enabled.default(true),
    limit: OmoAtomicContextShape.limit.default(5),
    budget_chars: OmoAtomicContextShape.budget_chars.default(8000),
    timeout_ms: OmoAtomicContextShape.timeout_ms.default(1000),
    cache_ttl_ms: OmoAtomicContextShape.cache_ttl_ms.default(15_000),
  })
  .strict()

const OmoAtomicRecordingSettingsLayerSchema = z.object(OmoAtomicRecordingShape).partial().strict()

const OmoAtomicRecordingSettingsSchema = z
  .object({
    enabled: OmoAtomicRecordingShape.enabled.default(true),
    owner: OmoAtomicRecordingShape.owner.default("auto"),
    timeout_ms: OmoAtomicRecordingShape.timeout_ms.default(30_000),
  })
  .strict()

/** One config layer's `atomic` block: every key optional and no defaults, so an empty block overrides nothing. */
export const OmoAtomicSettingsLayerSchema = z
  .object({
    /** Opt in to the Atomic CLI integration. Only the user config may set it (default: false). */
    enabled: z.boolean(),
    /** Absolute path of the `atomic` executable; unset resolves `atomic` on PATH. Only the user config may set it. */
    binary_path: AtomicBinaryPathSchema,
    context: OmoAtomicContextSettingsLayerSchema,
    why_timeout_ms: z.number().int().min(1).max(1500),
    recording: OmoAtomicRecordingSettingsLayerSchema,
    isolation: OmoAtomicIsolationLayerSchema,
    git_bridge: OmoAtomicGitBridgeLayerSchema,
    displacement: OmoAtomicDisplacementLayerSchema,
    /** Broker settings. Only the user config may set them. */
    broker: OmoAtomicBrokerLayerSchema,
    /** Scope of legacy memory displaced by Atomic. Only the user config may set it. */
    memory_scope: AtomicMemoryScopeSchema,
    /** Incremental knowledge-graph enrichment of OMO-recorded changes. Only the user config may set it. */
    enrich: OmoAtomicEnrichLayerSchema,
  })
  .partial()
  .strict()

export const OmoAtomicSettingsSchema = z
  .object({
    enabled: z.boolean().default(false),
    binary_path: AtomicBinaryPathSchema.optional(),
    context: OmoAtomicContextSettingsSchema.default(() => OmoAtomicContextSettingsSchema.parse({})),
    why_timeout_ms: z.number().int().min(1).max(1500).default(1500),
    recording: OmoAtomicRecordingSettingsSchema.default(() => OmoAtomicRecordingSettingsSchema.parse({})),
    isolation: OmoAtomicIsolationSchema.default(() => OmoAtomicIsolationSchema.parse({})),
    git_bridge: OmoAtomicGitBridgeSchema,
    displacement: OmoAtomicDisplacementSchema.default(() => OmoAtomicDisplacementSchema.parse({})),
    broker: OmoAtomicBrokerSchema.default(() => OmoAtomicBrokerSchema.parse({})),
    memory_scope: AtomicMemoryScopeSchema.default("project_only"),
    enrich: OmoAtomicEnrichSchema.default(() => OmoAtomicEnrichSchema.parse({})),
  })
  .strict()

export type OmoAtomicBrokerTransport = z.infer<typeof OmoAtomicBrokerTransportSchema>
export type OmoAtomicIsolationIntentPolicy = z.infer<typeof OmoAtomicIsolationIntentPolicySchema>
export type OmoAtomicIsolationAuditBlockOn = z.infer<typeof OmoAtomicIsolationAuditBlockOnSchema>
export type OmoAtomicIsolationAuditSettings = z.infer<typeof OmoAtomicIsolationAuditSchema>
export type OmoAtomicIsolationSettings = z.infer<typeof OmoAtomicIsolationSchema>
export type OmoAtomicMemoryScope = z.infer<typeof AtomicMemoryScopeSchema>
export type OmoAtomicContextSettings = z.infer<typeof OmoAtomicContextSettingsSchema>
export type OmoAtomicRecordingSettings = z.infer<typeof OmoAtomicRecordingSettingsSchema>
export type OmoAtomicSettings = z.infer<typeof OmoAtomicSettingsSchema>
export type OmoAtomicSettingsLayer = z.infer<typeof OmoAtomicSettingsLayerSchema>

export interface OmoAtomicConfigView {
  readonly atomic?: OmoAtomicSettings
}

/** The effective Atomic settings of a loaded config, applying defaults when the section is absent. */
export function resolveOmoAtomicSettings(config: OmoAtomicConfigView): OmoAtomicSettings {
  return config.atomic ?? OmoAtomicSettingsSchema.parse({})
}
