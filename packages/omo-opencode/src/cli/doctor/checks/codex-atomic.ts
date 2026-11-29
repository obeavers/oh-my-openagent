import {
  codexRecordingState,
  inspectCodexAtomicAdoption,
  probeCodexAtomic,
  readCodexAtomicPolicy,
} from "@oh-my-opencode/omo-codex/atomic"
import type { CheckResult } from "../framework/types"
import { atomicCapabilityDetails } from "./atomic-capability-details"

export const CODEX_ATOMIC_CHECK_NAME = "Codex Atomic"

export async function checkCodexAtomic(): Promise<CheckResult> {
  const name = CODEX_ATOMIC_CHECK_NAME
  const cwd = process.cwd()
  const policy = readCodexAtomicPolicy({ cwd })
  const diagnostics = policy.diagnostics
    .filter((diagnostic) => diagnostic.kind === "unauthorized-setting")
    .map((diagnostic) => diagnostic.message)
  if (!policy.authorized)
    return {
      name,
      status: "skip",
      message: "Atomic is not enabled by user configuration.",
      details: diagnostics,
      issues: [],
    }
  const authorization = `Authorization: ${policy.authorization_source ?? "user configuration"}`
  const probe = await probeCodexAtomic(cwd, policy)
  if (probe.kind !== "ready") {
    const error = probe.kind === "unavailable" ? probe.error : undefined
    return {
      name,
      status: "warn",
      message: "Atomic is configured but unavailable.",
      details: [authorization, ...diagnostics, ...(error ? [`${error.code}: ${error.recovery}`] : [])],
      issues: [],
    }
  }
  const status = await probe.client.status({ cwd }).catch(() => undefined)
  const owner = codexRecordingState(policy)
  const adoption = status && (await inspectCodexAtomicAdoption(probe.repositoryRoot, status))
  return {
    name,
    status: owner === "disabled" && status && !status.needs_reindex && probe.identity === "present" ? "pass" : "warn",
    message: "Atomic context and semantic operations are available.",
    details: [
      authorization,
      ...diagnostics,
      `Atomic: ${probe.executable} (${probe.version.major}.${probe.version.minor}.${probe.version.patch})`,
      `Repository: ${probe.repositoryRoot}`,
      `View: ${status?.view ?? probe.currentView}`,
      `Identity: ${probe.identity}`,
      `Index: ${status ? (status.needs_reindex ? "needs reindex" : "current") : "unknown"}`,
      `Platform capability: ${probe.capabilities.mutations ? "reads and semantic writes" : "read-only"}`,
      ...(await atomicCapabilityDetails(probe.client)),
      `Recording owner: ${owner === "disabled" ? "disabled" : "unavailable (recording_owner_unknown)"}`,
      ...(owner === "disabled"
        ? []
        : [
            "Effective recorder collisions cannot be verified. OmO does not record. Attribution from external recorders in a shared checkout may be approximate.",
          ]),
      "Retained workspaces: not managed by this component.",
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
    issues: [],
  }
}
