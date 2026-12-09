import { AtomicError } from "@oh-my-opencode/atomic-core"
import {
  codexManagedRecordingReceipts,
  codexRecordingState,
  inspectCodexAtomicAdoption,
  inspectAtomicBroker,
  probeCodexAtomic,
  readCodexAtomicPolicy,
} from "@oh-my-opencode/omo-codex/atomic"
import { atomicBrokerDetails } from "./atomic-broker"
import type { CheckResult } from "../framework/types"
import { atomicCapabilityDetails } from "./atomic-capability-details"
import { atomicPublicationDetails } from "./atomic-publication-details"

export const CODEX_ATOMIC_CHECK_NAME = "Codex Atomic"
const RECORDER_UNVERIFIED =
  "Effective recorder collisions cannot be verified in auto mode. Set `atomic.recording.owner` to `omo` for OmO broker recording, or run `atomic agent enable codex` for native Atomic hooks."
const RECORDER_CONFLICT =
  "Native Atomic Codex hooks are installed while `atomic.recording.owner` is set to `omo`. Set `atomic.recording.owner` to `external` or remove the native Codex hook."

function formatCodexRecordingOwner(owner: ReturnType<typeof codexRecordingState>): string {
  switch (owner) {
    case "disabled":
      return "disabled"
    case "external":
      return "external (recording.owner=external)"
    case "omo":
      return "omo (explicit opt-in)"
    case "unavailable":
      return "unavailable (unsupported platform, capability, or missing identity)"
    case "recording_owner_conflict":
      return "conflict (recording_owner_conflict)"
    case "recording_owner_unknown":
      return "unavailable (recording_owner_unknown)"
  }
}

export type CodexAtomicDoctorDeps = {
  readonly cwd?: string
  readonly policy?: ReturnType<typeof readCodexAtomicPolicy>
  readonly probe?: typeof probeCodexAtomic
  readonly inspectBroker?: typeof inspectAtomicBroker
  readonly readReceipts?: typeof codexManagedRecordingReceipts
  readonly platform?: NodeJS.Platform
}

export async function checkCodexAtomic(deps: CodexAtomicDoctorDeps = {}): Promise<CheckResult> {
  const name = CODEX_ATOMIC_CHECK_NAME
  const cwd = deps.cwd ?? process.cwd()
  const policy = deps.policy ?? readCodexAtomicPolicy({ cwd })
  const diagnostics = policy.diagnostics
    .filter((diagnostic) => diagnostic.kind === "unauthorized-setting")
    .map((diagnostic) => diagnostic.message)
  if (!policy.authorized) {
    if (diagnostics.length > 0) {
      return {
        name,
        status: "warn",
        message:
          "Atomic is disabled because project-level atomic settings require user authorization in ~/.omo/omo.jsonc.",
        details: diagnostics,
        issues: diagnostics.map((message) => ({
          title: "unauthorized_project_atomic",
          description: `${message}. Move user-only atomic settings to ~/.omo/omo.jsonc to enable them.`,
          severity: "warning" as const,
        })),
      }
    }
    return {
      name,
      status: "skip",
      message: "Atomic is not enabled by user configuration.",
      details: diagnostics,
      issues: [],
    }
  }
  const broker = await atomicBrokerDetails(
    cwd,
    policy.settings,
    deps.inspectBroker ?? inspectAtomicBroker,
    undefined,
    deps.platform,
  )
  const authorization = `Authorization: ${policy.authorization_source ?? "user configuration"}`
  const probe = await (deps.probe ?? probeCodexAtomic)(cwd, policy)
  if (probe.kind !== "ready") {
    const error = probe.kind === "unavailable" ? probe.error : undefined
    const bridgeEnabled = policy.settings.git_bridge.enabled
    return {
      name,
      status: "warn",
      message: "Atomic is configured but unavailable.",
      details: [
        authorization,
        ...broker.details,
        ...diagnostics,
        ...(error?.code === "not_repository"
          ? [
              bridgeEnabled
                ? "Onboarding hint: run `atomic init`, or call `atomic_git_bridge` (`preview`, then `import` with `confirm: true`) after approval."
                : "Onboarding hint: run `atomic init` in this directory to initialize an Atomic repository.",
            ]
          : []),
        ...(error ? [`${error.code}: ${error.recovery}`] : []),
      ],
      issues: [
        error
          ? {
              title: error.code,
              description:
                error.code === "not_repository"
                  ? bridgeEnabled
                    ? "Git history has not been adopted into Atomic. Run `atomic init` or `atomic_git_bridge` (`preview` -> `import`)."
                    : "Not an Atomic repository. Run `atomic init` to initialize Atomic here."
                  : error.recovery,
              severity: "warning",
            }
          : {
              title: "atomic_unavailable",
              description: "Atomic is configured for Codex but could not be initialized.",
              severity: "warning",
            },
      ],
    }
  }
  let statusError: AtomicError | undefined
  const status = await probe.client.status({ cwd }).catch((error: unknown) => {
    if (error instanceof AtomicError) statusError = error
    return undefined
  })
  const owner = codexRecordingState(policy, probe.hookInstalledAgents, {
    platform: deps.platform ?? process.platform,
    capabilities: probe.capabilities,
    identity: probe.identity,
  })
  const adoption = status && (await inspectCodexAtomicAdoption(probe.repositoryRoot, status))
  const receipts = await (deps.readReceipts ?? codexManagedRecordingReceipts)(probe.repositoryRoot).catch(
    () => undefined,
  )
  const pending = receipts?.filter((receipt) => receipt.pending !== undefined)
  const issues: CheckResult["issues"] = []
  if (!broker.healthy) {
    issues.push({
      title: "broker_unhealthy",
      description: broker.details.join("; "),
      severity: "warning",
    })
  }
  if (broker.transportFallbackWarning !== undefined) {
    issues.push({
      title: "transport_fallback",
      description: broker.transportFallbackWarning,
      severity: "warning",
    })
  }
  for (const message of diagnostics) {
    issues.push({
      title: "unauthorized_project_atomic",
      description: `${message}. Move user-only atomic settings to ~/.omo/omo.jsonc to apply them.`,
      severity: "warning",
    })
  }
  if (probe.identity !== "present") {
    issues.push({
      title: "identity_missing",
      description: "Signed operations require an Atomic identity. Run `atomic identity new`.",
      severity: "warning",
    })
  }
  if (status === undefined) {
    issues.push(
      statusError?.code === "span_migration_required"
        ? {
            title: statusError.code,
            description: statusError.recovery,
            severity: "warning",
          }
        : {
            title: "status_unavailable",
            description: "Unable to read Atomic repository status.",
            severity: "warning",
          },
    )
  } else if (status.needs_reindex) {
    issues.push({
      title: "stale_index",
      description:
        "The vault index is stale; vault context injection continues with a stale marker until reindexed. Run `atomic query reindex`.",
      severity: "warning",
    })
  }
  if (owner === "recording_owner_unknown") {
    issues.push({
      title: "recording_owner_unknown",
      description: RECORDER_UNVERIFIED,
      severity: "warning",
    })
  }
  if (owner === "recording_owner_conflict") {
    issues.push({
      title: "recording_owner_conflict",
      description: RECORDER_CONFLICT,
      severity: "warning",
    })
  }
  if (pending === undefined) {
    issues.push({
      title: "recording_receipts_unavailable",
      description: "Unable to inspect Codex managed Atomic recording receipts.",
      severity: "warning",
    })
  } else if (pending.length > 0) {
    issues.push({
      title: "recording_pending",
      description: `${pending.length} unresolved Codex managed Atomic recording ${pending.length === 1 ? "receipt remains" : "receipts remain"}.`,
      severity: "warning",
    })
  }
  const publication = await atomicPublicationDetails(probe.client, {
    cwd: probe.repositoryRoot,
    signal: AbortSignal.timeout(5000),
  })
  if (publication.issue !== undefined) issues.push(publication.issue)
  return {
    name,
    status: issues.length === 0 ? "pass" : "warn",
    message: "Atomic context and semantic operations are available.",
    details: [
      authorization,
      ...diagnostics,
      ...broker.details,
      `Atomic: ${probe.executable} (${probe.version.major}.${probe.version.minor}.${probe.version.patch})`,
      `Repository: ${probe.repositoryRoot}`,
      `View: ${status?.view ?? probe.currentView}`,
      `Identity: ${probe.identity}`,
      `Index: ${status ? (status.needs_reindex ? "needs reindex" : "current") : "unknown"}`,
      `Platform capability: ${probe.capabilities.mutations ? "reads and semantic writes" : "read-only"}`,
      ...(statusError?.code === "span_migration_required" ? [`Migration hint: ${statusError.recovery}`] : []),
      ...(await atomicCapabilityDetails(probe.client, AbortSignal.timeout(5000))),
      ...publication.details,
      `Recording owner: ${formatCodexRecordingOwner(owner)}`,
      ...(owner === "recording_owner_unknown" ? [RECORDER_UNVERIFIED] : []),
      ...(owner === "recording_owner_conflict" ? [RECORDER_CONFLICT] : []),
      ...(pending === undefined
        ? ["Codex managed recording receipts unavailable."]
        : [
            `Atomic managed Codex receipts for ${probe.repositoryRoot}: queued=0, in_flight=${pending.length}`,
            ...pending.map((receipt) => `Unresolved ${receipt.pending} for ${receipt.session}: ${receipt.path}`),
            ...(pending.length > 0
              ? ["Managed receipts store keys, not payloads. Automatic replay is unavailable."]
              : []),
          ]),
      ...(adoption
        ? [
            `Git-tracked files not recorded by Atomic: ${adoption.unrecordedCount}`,
            ...(adoption.unrecordedCount
              ? ["To adopt files manually, use atomic add then atomic record, or atomic git import for Git history."]
              : []),
            `Untracked and unignored Atomic metadata: ${adoption.exposedMetadata.join(", ") || "none"}`,
          ]
        : ["Git adoption and ignore status unavailable."]),
    ],
    issues,
  }
}
