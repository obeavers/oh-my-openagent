export { type AtomicClient, type AtomicProcessBinding, createAtomicClient } from "./client"
export type { AtomicHookDispatch } from "./client-agent"
export { createIntentKickoff, intentKickoffReceipts } from "./intent-kickoff"
export type { AtomicIntentStatusChange } from "./client-intent"
export type { AtomicCallOptions } from "./client-runner"
export type { AtomicMemoryRequest, AtomicVaultContextRequest } from "./client-vault"
export {
  ATOMIC_STALE_REFERENCE,
  type AtomicContextDiagnostic,
  type AtomicContextReference,
  type AtomicContextRequest,
  type AtomicContextScope,
  type AtomicContextService,
  type InvalidateAtomicContext,
  createAtomicContextService,
  formatAtomicContextReference,
} from "./context"
export {
  ATOMIC_HOOK_VERBS,
  type AtomicCompatibility,
  type AtomicHookAgent,
  type AtomicHookVerb,
  type AtomicIntentDocument,
  type AtomicIntentKind,
  type AtomicIntentStatus,
  type AtomicMemoryKind,
  type AtomicVersion,
} from "./contracts"
export {
  type ApplyDistillationOptions,
  type DistillationAction,
  type DistillationCandidate,
  type DistillationLedger,
  type DistillationLedgerEntry,
  type DistillationMove,
  type DistillationPlan,
  type DistillationReport,
  applyDistillation,
  distillationLedger,
  planDistillation,
} from "./distillation"
export { type AtomicEditedFiles, atomicEditPaths, createAtomicEditedFiles } from "./edited-files"
export {
  type AtomicEnrichScheduler,
  type AtomicEnrichSchedulerOptions,
  createAtomicEnrichScheduler,
} from "./enrich-scheduler"
export {
  type IntentProjection,
  type IntentProjectionItem,
  applyIntentProjection,
  projectIntent,
} from "./intent-projection"
export type { AtomicMemoryStatus } from "./memory-lifecycle"
export { AtomicError, type AtomicErrorCode } from "./errors"
export { atomicOperationInputs, atomicOperationMutates } from "./operation-input"
export { createAtomicOperations } from "./operations"
export { type AtomicProbe, type AtomicProbeOptions, probeAtomic } from "./probe"
export { type AtomicSpawn, type AtomicSpawnOutcome, type AtomicSpawnRequest, spawnAtomicProcess } from "./process"
export {
  type AtomicPendingRecording,
  type AtomicRecordingLock,
  type AtomicRecordingJournal,
  checkAtomicRecordingHealth,
  createAtomicRecordingCoordinator,
} from "./recording"
export {
  atomicRecordingJournalPath,
  inspectAtomicRecordingJournal,
  openAtomicRecordingJournal,
} from "./recording-journal"
export { type AtomicTurnUsage, type AtomicUsageLedger, createAtomicUsageLedger } from "./recording-usage"
export {
  type AtomicRecorderInventory,
  type AtomicRecordingAdmission,
  type AtomicRecordingCorrelation,
  type AtomicRecordingEvent,
  type AtomicRecordingOwner,
  type AtomicRecordingSession,
  resolveAtomicRecordingOwner,
} from "./recording-session"
export { OMO_ATOMIC_SKILL_PATH } from "./skill"
export type { AtomicPromotionResult } from "./promotion"
export { createAtomicWorkspaceService, type AtomicWorkspaceOptions, type AtomicWorkspaceService } from "./workspace"
export type { AtomicWorkspaceRequest } from "./workspace-allocation"
export type { AtomicWorkspaceAdoption, AtomicWorkspaceAdoptionResult } from "./workspace-adoption"
export { AtomicWorkspaceDescriptorSchema, type AtomicWorkspaceDescriptor } from "./workspace-descriptor"
export type { AtomicCleanupResult } from "./workspace-sweep"
export { resolveAtomicWorkspaceCheckout } from "./workspace-owner"
export { resolveAtomicWorkspaceForCwd } from "./workspace-resolve"
export { createAtomicWhyInjector, loadAtomicWhyCard, withinAtomicWhyBudget } from "./why-injector"
