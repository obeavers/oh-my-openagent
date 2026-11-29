import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { AtomicError, probeAtomic } from "@oh-my-opencode/atomic-core"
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

export async function checkAtomic(): Promise<CheckResult> {
  const cwd = process.cwd()
  const { atomic: policy } = loadOmoOpenCodeConfigChain(cwd)
  if (!policy.authorized) {
    return { name, status: "skip", message: "Atomic is not enabled in the user configuration.", issues: [] }
  }
  const broker = await atomicBrokerDetails(cwd, policy.settings.binary_path)
  const authorization = `Authorization: ${policy.authorization_source ?? "user configuration"}`
  const signal = AbortSignal.timeout(5000)
  const ready = await probeAtomic({ cwd, policy, signal, ...atomicProcessOptions() })
  if (ready.kind !== "ready") {
    const error =
      ready.kind === "unavailable"
        ? ready.error
        : new AtomicError("unauthorized", { operation: "doctor", sideEffectsPossible: false })
    return {
      name,
      status: "warn",
      message: `Atomic configured but unavailable (${error.code}).`,
      details: [authorization, ...broker.details],
      issues: [{ title: error.code, description: error.recovery, severity: "warning" }],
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
    [ready.identity === "missing", "identity_missing", "Signed operations require an Atomic identity."],
    [!ready.capabilities.mutations, "read_only", "This platform or CLI version supports reads only."],
    [owner === "conflict", "recording_owner_conflict", "More than one configuration claims recording."],
    [owner === "unavailable", "recording_owner_unknown", "The recorder inventory is ambiguous."],
  ] as const)
    if (condition) issues.push({ title, description, severity: "warning" })
  const status = await ready.client.status({ cwd, signal }).catch((error: unknown) => {
    if (!(error instanceof AtomicError)) throw error
    issues.push({ title: error.code, description: error.recovery, severity: "warning" })
    return undefined
  })
  if (status?.needs_reindex)
    issues.push({
      title: "stale_index",
      description: "Vault context injection is paused until the index is current.",
      severity: "warning",
    })
  if (!broker.healthy)
    issues.push({ title: "broker_unhealthy", description: broker.details.join("; "), severity: "warning" })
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
  const publication = await atomicPublicationDetails(ready.client, { cwd: ready.repositoryRoot, signal })
  if (publication.issue !== undefined) issues.push(publication.issue)
  return {
    name,
    status: issues.length === 0 ? "pass" : "warn",
    message: "Atomic capability checked without writing.",
    issues,
    details: [
      authorization,
      `Binary: ${ready.executable} (${ready.version.text})`,
      `Repository: ${ready.repositoryRoot}`,
      `View: ${status?.view ?? ready.currentView}`,
      `Identity: ${ready.identity}`,
      `Recording owner (local configuration): ${owner}`,
      `Index stale: ${status?.needs_reindex ?? "unknown"}`,
      `Platform: ${process.platform}`,
      ...(await atomicCapabilityDetails(ready.client)),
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
