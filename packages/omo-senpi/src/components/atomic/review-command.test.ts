import { describe, expect, test } from "bun:test"
import { AtomicError, summarizeAtomicReviewReport, type AtomicReviewReport } from "@oh-my-opencode/atomic-core"
import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { formatAtomicReviewSummary, parseAtomicReviewArgs, registerAtomicReviewCommand } from "./review-command"

function makeReport(
  findings: ReadonlyArray<{
    readonly severity: string
    readonly summary: string
    readonly path?: string
    readonly line?: number
  }>,
  rating = "medium",
): AtomicReviewReport {
  return {
    schema_version: 1,
    purpose: "local_view_review",
    view_snapshot: {
      view: "dev",
      analysis: {
        findings: findings.map((f) => ({
          severity: f.severity,
          summary: f.summary,
          ...(f.path === undefined ? {} : { locations: [{ path: f.path, start_line: f.line }] }),
        })),
      },
      risk: {
        assessment: { rating },
      },
    },
  }
}

describe("atomic review command", () => {
  test("#given CLI argument strings #when parseAtomicReviewArgs parses them #then valid flags succeed and invalid combinations fail", () => {
    // given / when / then
    expect(parseAtomicReviewArgs("")).toEqual({ ok: true })
    expect(parseAtomicReviewArgs("--from feature --to dev --risk-profile strict --details")).toEqual({
      ok: true,
      from: "feature",
      to: "dev",
      riskProfile: "strict",
      details: true,
    })
    expect(parseAtomicReviewArgs("--view=work --risk-profile=default")).toEqual({
      ok: true,
      view: "work",
      riskProfile: "default",
    })
    expect(parseAtomicReviewArgs("--from feature").ok).toBe(false)
    expect(parseAtomicReviewArgs("--to dev").ok).toBe(false)
    expect(parseAtomicReviewArgs("--unknown").ok).toBe(false)
    expect(parseAtomicReviewArgs("--view").ok).toBe(false)
  })

  test("#given a report with more than 5 findings #when formatAtomicReviewSummary formats it #then top 5 highest severities are listed first with overflow note", () => {
    // given
    const report = makeReport(
      [
        { severity: "low", summary: "Low issue 1" },
        { severity: "info", summary: "Info issue 1" },
        { severity: "critical", summary: "Critical bug", path: "src/auth.ts", line: 42 },
        { severity: "high", summary: "High bug", path: "src/db.ts", line: 10 },
        { severity: "medium", summary: "Medium bug 1" },
        { severity: "medium", summary: "Medium bug 2" },
      ],
      "critical",
    )
    const summary = summarizeAtomicReviewReport(report, "high")

    // when
    const formatted = formatAtomicReviewSummary(report, summary, "feature -> dev")

    // then
    expect(formatted).toContain("Atomic review [feature -> dev]: risk=critical, verdict=BLOCKED (block_on=high)")
    expect(formatted).toContain("Findings (6): critical=1, high=1, medium=2, low=1, info=1")
    const criticalIdx = formatted.indexOf("[CRITICAL] Critical bug (src/auth.ts:42)")
    const highIdx = formatted.indexOf("[HIGH] High bug (src/db.ts:10)")
    expect(criticalIdx).toBeGreaterThan(-1)
    expect(highIdx).toBeGreaterThan(criticalIdx)
    expect(formatted).toContain("... and 1 more finding(s)")
  })

  test("#given /atomic-review command #when invoked for passing, blocked, and pre-0.23 runtimes #then notifications report the expected level and message", async () => {
    // given
    const notices: Array<{ readonly message: string; readonly type?: string }> = []
    const uiCtx = {
      ui: {
        notify: (message: string, type?: string) => {
          notices.push({ message, type })
        },
      },
    }
    const calls: unknown[] = []
    let nextResult: () => Promise<AtomicReviewReport> = async () => makeReport([], "low")

    const pi = new FakeExtensionAPI()
    registerAtomicReviewCommand(pi, {
      client: {
        version: { major: 0, minor: 22, patch: 1, text: "0.22.1" },
        review: async (req) => {
          calls.push(req)
          return await nextResult()
        },
      },
      cwd: "/repo",
      currentView: "dev",
      blockOn: "medium",
    })
    const command = pi.commands.find((entry) => entry.name === "atomic-review")
    const rawHandler = command?.options["handler"]
    if (typeof rawHandler !== "function") throw new Error("atomic-review command not registered")
    const handler = rawHandler as (args: string, ctx: unknown) => Promise<void>

    // when: passing review on default currentView
    await handler("", uiCtx)
    // when: blocked review comparing views
    nextResult = async () => makeReport([{ severity: "medium", summary: "Unchecked boundary" }], "medium")
    await handler("--from topic --to dev --details", uiCtx)
    // when: pre-0.23 version_unsupported error
    nextResult = async () => {
      throw new AtomicError("version_unsupported", {
        operation: "review",
        sideEffectsPossible: false,
        message: "review requires 0.23.0+",
      })
    }
    await handler("", uiCtx)
    // when: invalid arguments do not invoke review
    await handler("--from only-one", uiCtx)

    // then
    expect(calls).toHaveLength(3)
    expect(notices).toHaveLength(4)
    expect(notices[0]?.type).toBe("info")
    expect(notices[0]?.message).toContain("verdict=PASS")
    expect(notices[1]?.type).toBe("warning")
    expect(notices[1]?.message).toContain("topic -> dev")
    expect(notices[1]?.message).toContain("verdict=BLOCKED")
    expect(notices[2]?.type).toBe("warning")
    expect(notices[2]?.message).toContain("requires Atomic 0.23.0 or newer")
    expect(notices[2]?.message).toContain("0.22.1")
    expect(notices[3]?.type).toBe("warning")
    expect(notices[3]?.message).toContain("Both --from and --to are required")
  })
})
