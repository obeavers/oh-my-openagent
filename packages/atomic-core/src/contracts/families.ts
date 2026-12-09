import * as z from "zod"
import {
  AtomicAgentStatusSchema,
  AtomicFileSnapshotSchema,
  AtomicLifecycleStatusSchema,
  parseAtomicSessionFork,
} from "./agent"
import { LifecycleReceiptSchema } from "../workspace-descriptor"
import { parseShortConflicts } from "./conflicts"
import {
  AtomicPublicationReportSchema,
  AtomicQueryAskResultSchema,
  AtomicQueryCodeSchema,
  AtomicQueryEntitiesSchema,
  AtomicQueryNeighborsSchema,
  AtomicQuerySearchSchema,
  AtomicValidationReportSchema,
} from "./query"
import { AtomicReviewPublishResultSchema, AtomicReviewReportSchema } from "./review"
import { parseSandboxMaterialized, parseSandboxPointer, parseSandboxStaged } from "./sandbox"
import { AtomicAttestedTriageReviewSchema, AtomicTriageCandidatesSchema, AtomicTriageReviewSchema } from "./triage"
import {
  AtomicIntentDocumentSchema,
  AtomicIntentGraphSchema,
  AtomicIntentListSchema,
  AtomicMemoryCreatedSchema,
  AtomicMemoryDocumentSchema,
  AtomicMemoryListSchema,
  AtomicVaultContextSchema,
  parseConformance,
  parseCreatedIntentId,
  parseMemoryVerification,
} from "./vault"
import { AtomicChangeSchema, AtomicDiffSchema, AtomicLogSchema, AtomicStatusSchema, AtomicViewListSchema } from "./vcs"
import { type AtomicVersion, atomicVersionFamily } from "./version"

export const LifecycleRunSchema = z.object({
  run_id: z.uuid(),
  owner_agent: z.string(),
  owner_session_id: z.string(),
  executor_agent: z.string().nullable(),
  work_item_id: z.string().nullish(),
  view: z.string().nullable(),
  workdir: z.string(),
  expires_at: z.number(),
})

export type LifecycleRun = z.infer<typeof LifecycleRunSchema>

const contracts022 = {
  agentStatus: AtomicAgentStatusSchema,
  fileSnapshot: AtomicFileSnapshotSchema,
  lifecycleStatus: AtomicLifecycleStatusSchema,
  lifecycleRun: LifecycleRunSchema,
  lifecycleEnd: LifecycleReceiptSchema.extend({ ended: z.literal(true), lifecycle: LifecycleRunSchema }),
  change: AtomicChangeSchema,
  diff: AtomicDiffSchema,
  log: AtomicLogSchema,
  status: AtomicStatusSchema,
  views: AtomicViewListSchema,
  intentDocument: AtomicIntentDocumentSchema,
  intentGraph: AtomicIntentGraphSchema,
  intents: AtomicIntentListSchema,
  memoryCreated: AtomicMemoryCreatedSchema,
  memoryDocument: AtomicMemoryDocumentSchema,
  memories: AtomicMemoryListSchema,
  vaultContext: AtomicVaultContextSchema,
  queryAsk: AtomicQueryAskResultSchema,
  queryCode: AtomicQueryCodeSchema,
  queryEntities: AtomicQueryEntitiesSchema,
  queryNeighbors: AtomicQueryNeighborsSchema,
  querySearch: AtomicQuerySearchSchema,
  queryValidate: AtomicPublicationReportSchema,
  queryValidateReport: AtomicValidationReportSchema,
  triageCandidates: AtomicTriageCandidatesSchema,
  triageReview: AtomicTriageReviewSchema,
  triageReviewAttested: AtomicAttestedTriageReviewSchema,
  review: AtomicReviewReportSchema,
  reviewPublish: AtomicReviewPublishResultSchema,
  parseConformance,
  parseCreatedIntentId,
  parseMemoryVerification,
  parseShortConflicts,
  parseSandboxMaterialized,
  parseSandboxPointer,
  parseSandboxStaged,
  parseAtomicSessionFork,
} as const

const contracts023 = {
  ...contracts022,
} as const

type CapturedContracts = typeof contracts022
export type AtomicContracts = {
  readonly [K in keyof CapturedContracts]: CapturedContracts[K] extends z.ZodType
    ? z.ZodType<z.output<CapturedContracts[K]>>
    : CapturedContracts[K]
}

const contractFamilies: Readonly<Partial<Record<string, AtomicContracts>>> = {
  "0.22": contracts022,
  "0.23": contracts023,
}

export function contractsForAtomicVersion(version: AtomicVersion): AtomicContracts {
  return contractFamilies[atomicVersionFamily(version)] ?? contracts022
}
