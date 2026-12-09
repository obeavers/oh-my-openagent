import {
  AtomicError,
  collectAtomicReviewFindings,
  summarizeAtomicReviewReport,
  type AtomicAuditSummary,
  type AtomicClient,
  type AtomicReviewBlockOn,
  type AtomicReviewFinding,
  type AtomicReviewReport,
} from "@oh-my-opencode/atomic-core"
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

export type ParsedAtomicReviewArgs =
  | {
      readonly ok: true
      readonly from?: string
      readonly to?: string
      readonly view?: string
      readonly riskProfile?: string
      readonly details?: boolean
    }
  | { readonly ok: false; readonly message: string }

const USAGE = "Usage: /atomic-review [--from <view> --to <view>] [--view <view>] [--risk-profile <name>] [--details]"

export function parseAtomicReviewArgs(rawArgs: string): ParsedAtomicReviewArgs {
  const tokens = rawArgs.trim().split(/\s+/).filter(Boolean)
  let from: string | undefined
  let to: string | undefined
  let view: string | undefined
  let riskProfile: string | undefined
  let details = false

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token === undefined) continue
    if (token === "--details") {
      details = true
      continue
    }
    const readValue = (flag: string): string | undefined => {
      const prefix = `${flag}=`
      if (token.startsWith(prefix)) return token.slice(prefix.length) || undefined
      if (token === flag) {
        index += 1
        return tokens[index]
      }
      return undefined
    }
    if (token === "--from" || token.startsWith("--from=")) {
      const value = readValue("--from")
      if (!value || value.startsWith("-")) return { ok: false, message: `Missing value for --from. ${USAGE}` }
      from = value
      continue
    }
    if (token === "--to" || token.startsWith("--to=")) {
      const value = readValue("--to")
      if (!value || value.startsWith("-")) return { ok: false, message: `Missing value for --to. ${USAGE}` }
      to = value
      continue
    }
    if (token === "--view" || token.startsWith("--view=")) {
      const value = readValue("--view")
      if (!value || value.startsWith("-")) return { ok: false, message: `Missing value for --view. ${USAGE}` }
      view = value
      continue
    }
    if (token === "--risk-profile" || token.startsWith("--risk-profile=")) {
      const value = readValue("--risk-profile")
      if (!value || value.startsWith("-")) return { ok: false, message: `Missing value for --risk-profile. ${USAGE}` }
      riskProfile = value
      continue
    }
    return { ok: false, message: `Unknown argument '${token}'. ${USAGE}` }
  }

  if ((from !== undefined) !== (to !== undefined)) {
    return { ok: false, message: `Both --from and --to are required when comparing views. ${USAGE}` }
  }

  return {
    ok: true,
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
    ...(view === undefined ? {} : { view }),
    ...(riskProfile === undefined ? {} : { riskProfile }),
    ...(details ? { details: true } : {}),
  }
}

const SEVERITY_ORDER: Readonly<Record<string, number>> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  info: 0,
}

function findingRank(finding: AtomicReviewFinding): number {
  const key = finding.severity?.trim().toLowerCase() ?? "info"
  return SEVERITY_ORDER[key] ?? 0
}

function formatLocation(finding: AtomicReviewFinding): string {
  const loc = finding.locations?.[0]
  if (loc === undefined) return ""
  const line = loc.start_line === undefined ? "" : `:${loc.start_line}`
  return ` (${loc.path}${line})`
}

export function formatAtomicReviewSummary(
  report: AtomicReviewReport,
  summary: AtomicAuditSummary,
  scopeLabel: string,
): string {
  const { counts } = summary
  const verdict = summary.blocked ? `BLOCKED (block_on=${summary.blockOn})` : "PASS"
  const lines = [
    `Atomic review [${scopeLabel}]: risk=${summary.riskRating}, verdict=${verdict}`,
    `Findings (${summary.totalFindings}): critical=${counts.critical}, high=${counts.high}, medium=${counts.medium}, low=${counts.low}, info=${counts.info}`,
  ]
  const findings = [...collectAtomicReviewFindings(report)].sort((a, b) => findingRank(b) - findingRank(a))
  const top = findings.slice(0, 5)
  if (top.length > 0) {
    lines.push("Top findings:")
    for (const finding of top) {
      const sev = (finding.severity ?? "info").toUpperCase()
      lines.push(`- [${sev}] ${finding.summary}${formatLocation(finding)}`)
    }
    if (findings.length > top.length) {
      lines.push(`... and ${findings.length - top.length} more finding(s)`)
    }
  }
  return lines.join("\n")
}

export type AtomicReviewCommandDeps = {
  readonly client: Pick<AtomicClient, "version" | "review">
  readonly cwd: string
  readonly currentView: string
  readonly blockOn?: AtomicReviewBlockOn
  readonly defaultRiskProfile?: string
  readonly timeoutMs?: number
}

export function registerAtomicReviewCommand(
  pi: Pick<SenpiExtensionAPI, "registerCommand">,
  deps: AtomicReviewCommandDeps,
): void {
  pi.registerCommand("atomic-review", {
    description: "Run an Atomic 0.23+ code review on the current view or between --from and --to views.",
    handler: async (args: string, ctx: unknown) => {
      const notify = notifier(ctx)
      const parsed = parseAtomicReviewArgs(args)
      if (!parsed.ok) {
        notify?.(parsed.message, "warning")
        return
      }
      const timeoutMs = deps.timeoutMs ?? 30_000
      try {
        const report = await deps.client.review({
          cwd: deps.cwd,
          from: parsed.from,
          to: parsed.to,
          view: parsed.from === undefined ? (parsed.view ?? deps.currentView) : undefined,
          riskProfile: parsed.riskProfile ?? deps.defaultRiskProfile,
          details: parsed.details,
          signal: AbortSignal.timeout(timeoutMs),
        })
        const summary = summarizeAtomicReviewReport(report, deps.blockOn ?? "critical")
        const scopeLabel =
          parsed.from !== undefined && parsed.to !== undefined
            ? `${parsed.from} -> ${parsed.to}`
            : (parsed.view ?? report.view_snapshot?.view ?? report.source?.view ?? deps.currentView)
        notify?.(formatAtomicReviewSummary(report, summary, scopeLabel), summary.blocked ? "warning" : "info")
      } catch (error) {
        if (!(error instanceof AtomicError)) throw error
        if (error.code === "version_unsupported") {
          notify?.(
            `Atomic review requires Atomic 0.23.0 or newer (installed: ${deps.client.version.text}). Upgrade the Atomic CLI to use /atomic-review.`,
            "warning",
          )
          return
        }
        notify?.(`Atomic review failed (${error.code}): ${error.message} ${error.recovery}`, "error")
      }
    },
  })
}
