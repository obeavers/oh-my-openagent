import {
  AtomicError,
  inspectAtomicRecordingJournal,
  inspectGitAtomicAdoption,
  atomicRecordingJournalPath,
  type AtomicClient,
  type AtomicSpawn,
  type GitAtomicAdoptionReport,
} from "@oh-my-opencode/atomic-core"
import type { OmoAtomicSettings } from "@oh-my-opencode/omo-config-core"
import type { SenpiExtensionAPI } from "../../extension/types"

type Notify = (message: string, type?: "info" | "warning" | "error") => void

function notifier(ctx: unknown): Notify | undefined {
  if (typeof ctx !== "object" || ctx === null || !("ui" in ctx)) return undefined
  const { ui } = ctx
  if (typeof ui !== "object" || ui === null || !("notify" in ui) || typeof ui.notify !== "function") return undefined
  const notify = ui.notify.bind(ui)
  return (message, type) => {
    notify(message, type)
  }
}

export type AtomicDoctorCommandDeps = {
  readonly client: Pick<AtomicClient, "version" | "status" | "capabilityTable" | "supportsCapability">
  readonly repositoryRoot: string
  readonly currentView: string
  readonly identity: "present" | "missing"
  readonly settings: OmoAtomicSettings
  readonly environment: Readonly<Record<string, string>>
  readonly brokerHealth?: () => Promise<{ readonly healthy: boolean; readonly detail?: string }>
  readonly recordingJournal?: () => Promise<readonly { readonly state: string }[]>
  readonly inspectAdoption?: (untrackedPaths: ReadonlySet<string>) => Promise<GitAtomicAdoptionReport | undefined>
  readonly spawn?: AtomicSpawn
  readonly timeoutMs?: number
}

export type AtomicDoctorOutput = {
  readonly level: "info" | "warning"
  readonly lines: readonly string[]
  readonly issues: readonly string[]
}

const CAPABILITY_CHECKS = ["review", "review_from_to", "review_publish", "doctor_migrate_spans"] as const

export async function runAtomicDoctor(deps: AtomicDoctorCommandDeps): Promise<AtomicDoctorOutput> {
  const timeoutMs = deps.timeoutMs ?? 5000
  const budget = () => AbortSignal.timeout(timeoutMs)
  const issues: string[] = []
  const lines: string[] = [
    `Atomic doctor (${deps.client.version.text})`,
    `Repository: ${deps.repositoryRoot}`,
    `Identity: ${deps.identity}`,
    `Isolation: intent_policy=${deps.settings.isolation.intent_policy}, audit=${deps.settings.isolation.audit.enabled ? `on (block_on=${deps.settings.isolation.audit.block_on})` : "off"}`,
  ]

  if (deps.identity === "missing") {
    issues.push("identity_missing: Run 'atomic identity new' to enable signed mutations and recording.")
  }

  let statusView = deps.currentView
  let untrackedPaths: Set<string> | undefined
  try {
    const status = await deps.client.status({ cwd: deps.repositoryRoot, signal: budget() })
    statusView = status.view
    untrackedPaths = new Set(status.entries.filter((entry) => entry.status === "untracked").map((entry) => entry.path))
    lines.push(`View: ${status.view} (${status.clean ? "clean" : `${status.entries.length} pending`})`)
    if (status.needs_reindex) {
      issues.push("stale_index: Vault index is stale; run 'atomic query reindex'.")
    }
  } catch (error) {
    lines.push(`View: ${statusView} (status unavailable)`)
    if (error instanceof AtomicError) {
      if (error.code === "span_migration_required") {
        issues.push(`span_migration_required: ${error.recovery}`)
      } else {
        issues.push(`${error.code}: ${error.recovery}`)
      }
    } else {
      issues.push(`status_error: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const capResults = await Promise.all(
    CAPABILITY_CHECKS.map(async (name) => {
      try {
        const supported = (await deps.client.supportsCapability(name)) === true
        return [name, supported] as const
      } catch {
        return [name, false] as const
      }
    }),
  )
  lines.push(`Capabilities: ${capResults.map(([name, ok]) => `${name}=${ok ? "yes" : "no"}`).join(", ")}`)
  if (deps.client.version.major === 0 && deps.client.version.minor < 23) {
    lines.push("Hint: Upgrade Atomic to 0.23.0+ for atomic review, publish_review, and span migration checks.")
  }

  if (deps.brokerHealth !== undefined) {
    try {
      const health = await deps.brokerHealth()
      lines.push(`Broker: ${health.healthy ? "healthy" : "unhealthy"}${health.detail ? ` (${health.detail})` : ""}`)
      if (!health.healthy) {
        issues.push(`broker_unhealthy: ${health.detail ?? "Atomic broker is not healthy."}`)
      }
    } catch (error) {
      lines.push("Broker: unavailable")
      issues.push(`broker_unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  try {
    const entries =
      deps.recordingJournal !== undefined
        ? await deps.recordingJournal()
        : await inspectAtomicRecordingJournal(atomicRecordingJournalPath("pi"), deps.repositoryRoot)
    const pending = entries.filter((entry) => entry.state === "in_flight" || entry.state === "pending").length
    lines.push(`Recording journal: ${pending} pending`)
    if (pending > 0) {
      issues.push(`recording_pending: ${pending} recording entry/entries pending in the journal.`)
    }
  } catch (error) {
    lines.push(`Recording journal: unavailable (${error instanceof Error ? error.message : String(error)})`)
  }

  if (untrackedPaths !== undefined) {
    const adoption =
      deps.inspectAdoption !== undefined
        ? await deps.inspectAdoption(untrackedPaths)
        : await inspectGitAtomicAdoption({
            cwd: deps.repositoryRoot,
            untrackedPaths,
            environment: deps.environment,
            spawn: deps.spawn,
            timeoutMs: Math.min(timeoutMs, 2000),
          })
    if (adoption !== undefined) {
      const exposed = adoption.exposedMetadata.length > 0 ? adoption.exposedMetadata.join(", ") : "none"
      lines.push(`Git adoption: ${adoption.unrecordedCount} unrecorded tracked file(s); exposed metadata: ${exposed}`)
      if (adoption.unrecordedCount > 0) {
        issues.push(
          `git_unrecorded: ${adoption.unrecordedCount} Git-tracked file(s) are untracked by Atomic. Run 'atomic add' + 'atomic record' or 'atomic git import'.`,
        )
      }
      if (adoption.exposedMetadata.length > 0) {
        issues.push(
          `git_exposed_metadata: Add ${adoption.exposedMetadata.join(", ")} to .gitignore so internal Atomic metadata stays ignored.`,
        )
      }
    }
  }

  if (issues.length > 0) {
    lines.push("Issues:")
    for (const issue of issues) lines.push(`- ${issue}`)
  } else {
    lines.push("Status: healthy (no issues detected)")
  }

  return { level: issues.length > 0 ? "warning" : "info", lines, issues }
}

export function registerAtomicDoctorCommand(
  pi: Pick<SenpiExtensionAPI, "registerCommand">,
  deps: AtomicDoctorCommandDeps,
): void {
  pi.registerCommand("atomic-doctor", {
    description: "Run read-only Atomic health, capability, broker, recording, and Git adoption diagnostics.",
    handler: async (_args: string, ctx: unknown) => {
      const notify = notifier(ctx)
      try {
        const result = await runAtomicDoctor(deps)
        notify?.(result.lines.join("\n"), result.level)
      } catch (error) {
        if (!(error instanceof AtomicError)) throw error
        notify?.(`Atomic doctor failed (${error.code}): ${error.message} ${error.recovery}`, "error")
      }
    },
  })
}
