import * as z from "zod"

export const workspaceId = z.string().regex(/^atomic-[0-9a-f]{32}$/)
export const runViewId = z.string().regex(/^omo-run-[a-zA-Z0-9_-]{1,128}$/)
export const atomicHash = z.string().regex(/^[A-Z2-7]{52}$/)
export const LifecycleReceiptSchema = z.object({
  sessions: z.array(
    z.object({
      session_id: z.string(),
      agent_name: z.string(),
      view: z.string().nullable(),
      turn_count: z.number().int().nonnegative(),
      status: z.string(),
      change_hashes: z.array(atomicHash),
    }),
  ),
  change_hashes: z.array(atomicHash),
  views: z.array(z.string()),
})
const name = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/)
const pid = z.number().int().positive()
const markerHash = z.string().regex(/^[0-9a-f]{64}$/)
const executor = z.enum(["pi", "opencode", "codex"])

export const AtomicWorkspaceDescriptorSchema = z.strictObject({
  schema_version: z.literal(1),
  provider: z.literal("atomic"),
  workspace_id: workspaceId,
  repository_root: z.string(),
  source_view: name,
  view: workspaceId,
  target_view: name,
  base_dir: z.string(),
  sandbox_dir: z.string(),
  relative_cwd: z.string(),
  owner: z.strictObject({
    host: z.strictObject({ pid }),
    child: z
      .discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("process"), pid }),
        z.strictObject({ kind: z.literal("host-session"), socket: name, session_path: name }),
      ])
      .optional(),
  }),
  owner_marker_hash: markerHash.optional(),
  pending_adoption: z
    .strictObject({
      host_pid: pid,
      marker_hash: markerHash,
      session_id: name,
      executor,
    })
    .optional(),
  session_id: name,
  recorder_session_id: name.optional(),
  executor,
  work_item: name,
  lease_seconds: z.number().int().positive(),
  lifecycle_run_id: z.uuid().optional(),
  lifecycle_ended: z.boolean(),
  lifecycle_receipt: LifecycleReceiptSchema.optional(),
  base_state: atomicHash,
  run_base_count: z.number().int().nonnegative().optional(),
  run_id: z.string().optional(),
  remediates: workspaceId.optional(),
  stopped_source: z
    .strictObject({
      state: atomicHash,
      hashes: z.array(atomicHash),
      files: z.array(z.tuple([z.string(), z.string()])),
    })
    .optional(),
  phase: z.enum([
    "allocating",
    "created",
    "running",
    "stopped",
    "reviewing",
    "promoting",
    "promoted",
    "integrated",
    "retained",
    "cleanup_pending",
    "cleaned",
    "indeterminate",
  ]),
  operation_id: z.uuid(),
  // A direct integration records the run state it started from; the broker queue records the whole run snapshot it replays.
  integration_before: z
    .union([
      atomicHash,
      z.object({
        priorFiles: z.array(z.tuple([z.string(), z.string()])),
        state: atomicHash,
        hashes: z.array(atomicHash),
        files: z.array(z.tuple([z.string(), z.string()])),
      }),
    ])
    .optional(),
  integrated_generation: atomicHash.optional(),
  promoted_generation: atomicHash.optional(),
  retained_reason: z.string().optional(),
  triage_code: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{0,79}$/)
    .optional(),
  triage_review_target: z
    .string()
    .regex(/^[0-9A-HJKMNP-TV-Z]{26}$/)
    .optional(),
  cleanup_proof: z.strictObject({ state: atomicHash, target: name }).optional(),
})

export type AtomicWorkspaceDescriptor = Readonly<z.infer<typeof AtomicWorkspaceDescriptorSchema>>
