import { execFile } from "node:child_process"
import { promisify } from "node:util"
import {
  AtomicError,
  atomicMutationRefusal,
  createGitDisplacementGate,
  probeAtomic,
  type AtomicGitDisplacement,
} from "@oh-my-opencode/atomic-core"
import { atomicProcessOptions } from "../../../features/atomic/runtime"
import { findInstalledOpenCodeRecorder, openCodeRecordingOwner } from "../../../features/atomic/recorder-inventory"
import { loadOmoOpenCodeConfigChain } from "../../../plugin-config/omo-config-chain"
import { loadOpencodePlugins } from "../../../shared/load-opencode-plugins"
import type { CheckResult } from "../framework/types"
import { atomicBrokerDetails } from "./atomic-broker"
import { atomicCapabilityDetails } from "./atomic-capability-details"
import { atomicRecordingDetails } from "./atomic-recording"
import { atomicPublicationDetails } from "./atomic-publication-details"

const name = "Atomic"
const run = promisify(execFile)
const STEP_TIMEOUT_MS = 5000

export type AtomicDoctorDeps = {
  readonly cwd?: string
  readonly policy?: ReturnType<typeof loadOmoOpenCodeConfigChain>["atomic"]
  readonly probe?: typeof probeAtomic
  readonly stepTimeoutMs?: number
}

function gitDisplacementDetail(displacement: AtomicGitDisplacement): string {
  return displacement.active
    ? `Git displacement (displacement.git_master): active, verified for view ${displacement.view}`
    : `Git displacement (displacement.git_master): inactive (${displacement.reason})`
}

async function gitAdoption(cwd: string, untracked: Set<string>): Promise<string[]> {
  const flags = { cwd, timeout: 1500, maxBuffer: 8 * 1024 * 1024 }
  try {
    const [{ stdout: tracked }, { stdout: exposed }] = await Promise.all([
      run("git", ["ls-files", "--cached", "-z"], flags),
      run(
        "git",
        ["ls-files", "--others", "--exclude-standard", "--directory", "-z", "--", ".atomic", ".vault", ".atomicignore"],
        flags,
      ),
    ])
    const count = new Set(tracked.split("\0").filter((path) => untracked.has(path))).size
    const visible = [
      ...new Set(
        exposed
          .split("\0")
          .filter(Boolean)
          .map((path) => path.split("/")[0]),
      ),
    ]
    return [
      `Git-tracked files untracked by Atomic: ${count}`,
      `Atomic metadata untracked and unignored in Git: ${visible.join(", ") || "none"}`,
      ...(count === 0
        ? []
        : ["To adopt files, run atomic add and atomic record, or atomic git import to preserve history."]),
    ]
  } catch {
    return ["Git adoption comparison unavailable."]
  }
}

export async function checkAtomic(deps: AtomicDoctorDeps = {}): Promise<CheckResult> {
  const cwd = deps.cwd ?? process.cwd()
  const policy = deps.policy ?? loadOmoOpenCodeConfigChain(cwd).atomic
  // Each Atomic call gets its own budget, so a slow probe cannot starve the checks after it.
  const budget = () => AbortSignal.timeout(deps.stepTimeoutMs ?? STEP_TIMEOUT_MS)
  const unauthorizedDiagnostics = policy.diagnostics.filter((diagnostic) => diagnostic.kind === "unauthorized-setting")
  if (!policy.authorized) {
    if (unauthorizedDiagnostics.length > 0) {
      return {
        name,
        status: "warn",
        message:
          "Atomic is disabled because project-level atomic settings require user authorization in ~/.omo/omo.jsonc.",
        details: unauthorizedDiagnostics.map((diagnostic) => diagnostic.message),
        issues: unauthorizedDiagnostics.map((diagnostic) => ({
          title: "unauthorized_project_atomic",
          description: `${diagnostic.message}. Move user-only atomic settings to ~/.omo/omo.jsonc to enable them.`,
          severity: "warning" as const,
        })),
      }
    }
    return { name, status: "skip", message: "Atomic is not enabled in the user configuration.", issues: [] }
  }
  const broker = await atomicBrokerDetails(cwd, policy.settings)
  const authorization = `Authorization: ${policy.authorization_source ?? "user configuration"}`
  const bridgeEnabled = policy.settings.git_bridge.enabled
  const bridge = `Git causal bridge: ${bridgeEnabled ? "enabled (user opt-in)" : "disabled"}`
  const ready = await (deps.probe ?? probeAtomic)({ cwd, policy, signal: budget(), ...atomicProcessOptions() })
  if (ready.kind !== "ready") {
    const error =
      ready.kind === "unavailable"
        ? ready.error
        : new AtomicError("unauthorized", { operation: "doctor", sideEffectsPossible: false })
    return {
      name,
      status: "warn",
      message: `Atomic configured but unavailable (${error.code}).`,
      details: [
        authorization,
        ...broker.details,
        bridge,
        ...(error.code === "not_repository"
          ? [
              bridgeEnabled
                ? "Onboarding hint: run `atomic init`, or call `atomic_git_bridge` with operation `preview`, then `import` with `confirm: true` after approval."
                : "Onboarding hint: run `atomic init` in this directory to initialize an Atomic repository.",
            ]
          : []),
        gitDisplacementDetail({ active: false, reason: error.code }),
      ],
      issues: [
        {
          title: error.code,
          description:
            bridgeEnabled && error.code === "not_repository"
              ? "Git history has not been adopted into Atomic. Run `atomic init` or `atomic_git_bridge` (`preview` -> `import`)."
              : error.code === "not_repository"
                ? "Not an Atomic repository. Run `atomic init` to initialize Atomic here."
                : error.recovery,
          severity: "warning",
        },
      ],
    }
  }

  const installedFiles = findInstalledOpenCodeRecorder(cwd)
  const owner =
    policy.settings.recording.enabled && ready.capabilities.recording && ready.identity === "present"
      ? openCodeRecordingOwner({
          preference: policy.settings.recording.owner,
          installed: ready.hookInstalledAgents,
          registered: loadOpencodePlugins(cwd),
          installedFiles,
        })
      : "disabled"
  const issues: CheckResult["issues"] = []
  for (const [condition, title, description] of [
    [
      ready.identity === "missing",
      "identity_missing",
      "Signed operations require an Atomic identity. Run `atomic identity new`.",
    ],
    [!ready.capabilities.mutations, "read_only", "This platform or CLI version supports reads only."],
    [
      owner === "conflict",
      "recording_owner_conflict",
      "More than one configuration claims recording. Set `atomic.recording.owner` or run `atomic agent enable`.",
    ],
    [
      owner === "unavailable",
      "recording_owner_unknown",
      "The recorder inventory is ambiguous. Set `atomic.recording.owner` or run `atomic agent enable`.",
    ],
  ] as const)
    if (condition) issues.push({ title, description, severity: "warning" })
  const status = await ready.client.status({ cwd, signal: budget() }).catch((error: unknown) => {
    if (!(error instanceof AtomicError)) throw error
    issues.push({ title: error.code, description: error.recovery, severity: "warning" })
    return undefined
  })
  if (status?.needs_reindex)
    issues.push({
      title: "stale_index",
      description:
        "The vault index is stale; vault context injection continues with a stale marker until reindexed. Run `atomic query reindex`.",
      severity: "warning",
    })
  if (!broker.healthy)
    issues.push({ title: "broker_unhealthy", description: broker.details.join("; "), severity: "warning" })
  if (broker.transportFallbackWarning !== undefined)
    issues.push({ title: "transport_fallback", description: broker.transportFallbackWarning, severity: "warning" })
  for (const diagnostic of unauthorizedDiagnostics)
    issues.push({
      title: "unauthorized_project_atomic",
      description: `${diagnostic.message}. Move user-only atomic settings to ~/.omo/omo.jsonc to apply them.`,
      severity: "warning",
    })
  const recording = await atomicRecordingDetails(ready.repositoryRoot).catch((error: unknown) => {
    issues.push({ title: "recording_journal_unavailable", description: String(error), severity: "warning" })
    return undefined
  })
  if (recording?.unresolved)
    issues.push({
      title: "recording_pending",
      description: `${recording.unresolved} Atomic recording entries remain in the journals. Run doctor --verbose for details.`,
      severity: "warning",
    })
  const publication = await atomicPublicationDetails(ready.client, { cwd: ready.repositoryRoot, signal: budget() })
  if (publication.issue !== undefined) issues.push(publication.issue)
  const bridgeVerification = bridgeEnabled
    ? await ready.client.gitShimVerify({ cwd: ready.repositoryRoot, signal: budget() }).then(
        () => "Git bridge verification: Git HEAD matches the current Atomic view.",
        (error: unknown) => {
          if (!(error instanceof AtomicError)) throw error
          return `Git bridge verification failed: ${error.code}.`
        },
      )
    : undefined
  const displacement = await createGitDisplacementGate(ready.client)({
    settings: policy.settings,
    repository: ready.repositoryRoot,
    view: status?.view ?? ready.currentView,
    mutationRefusal: atomicMutationRefusal(ready, process.platform),
    signal: budget(),
  })
  return {
    name,
    status: issues.length === 0 ? "pass" : "warn",
    message: "Atomic capability checked without writing.",
    issues,
    details: [
      authorization,
      ...unauthorizedDiagnostics.map((diagnostic) => diagnostic.message),
      bridge,
      ...(bridgeVerification === undefined ? [] : [bridgeVerification]),
      gitDisplacementDetail(displacement),
      `Binary: ${ready.executable} (${ready.version.text})`,
      `Repository: ${ready.repositoryRoot}`,
      `View: ${status?.view ?? ready.currentView}`,
      `Identity: ${ready.identity}`,
      `Recording owner (local configuration): ${owner}`,
      `Index stale: ${status?.needs_reindex ?? "unknown"}`,
      `Platform: ${process.platform}`,
      ...(await atomicCapabilityDetails(ready.client, budget())),
      ...publication.details,
      "Recording attribution in a shared checkout is approximate.",
      ...broker.details,
      ...(recording?.details ?? []),
      ...(status === undefined
        ? []
        : await gitAdoption(
            ready.repositoryRoot,
            new Set(status.entries.filter((entry) => entry.status === "untracked").map((entry) => entry.path)),
          )),
    ],
  }
}
