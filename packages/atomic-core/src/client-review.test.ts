import { describe, expect, test } from "bun:test"
import { rm } from "node:fs/promises"
import { dirname } from "node:path"

import { createReplaySpawn, exited, readFixture } from "./__fixtures__/replay-spawn"
import { createAtomicClient } from "./client"
import { summarizeAtomicReviewReport } from "./contracts"
import { AtomicError } from "./errors"
import { prepareHumanAssistedReview } from "./human-assisted-review"
import { atomicOperationMutates } from "./operation-input"
import { createAtomicOperations } from "./operations"
import type { AtomicSpawnOutcome, AtomicSpawnRequest } from "./process"

const V023 = { major: 0, minor: 23, patch: 0, text: "0.23.0" }
const V022 = { major: 0, minor: 22, patch: 1, text: "0.22.1" }
const call = { cwd: "/tmp/atomic-fixture/repo" }

function clientWith(
  respond: (request: AtomicSpawnRequest) => AtomicSpawnOutcome,
  version: { major: number; minor: number; patch: number; text: string } = V023,
) {
  const replay = createReplaySpawn(respond)
  const client = createAtomicClient({
    executable: "/opt/atomic/bin/atomic",
    spawn: replay.spawn,
    environment: {},
    version,
  })
  return { client, requests: replay.requests }
}

async function rejection(promise: Promise<unknown>): Promise<AtomicError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(AtomicError)
    return error as AtomicError
  }
  throw new Error("expected AtomicError rejection")
}

describe("atomic review client (0.23 fixtures)", () => {
  test("#given real 0.23 review --from --to fixture #when calling client.review #then object view endpoints parse and findings are not double-counted", async () => {
    // given
    const fixture = readFixture("review-from-to-json.txt", "0.23")
    const { client, requests } = clientWith(() => exited(fixture))

    // when
    const report = await client.review({ ...call, from: "feature-draft", to: "dev" })
    const defaultSummary = summarizeAtomicReviewReport(report, "critical")
    const mediumSummary = summarizeAtomicReviewReport(report, "medium")

    // then
    expect(requests[0]?.args).toEqual(["review", "--json", "--from=feature-draft", "--to=dev"])
    expect(report.schema_version).toBe(5)
    expect(report.purpose).toBe("local_view_comparison_review")
    expect(report.view_comparison?.from).toMatchObject({ view: "feature-draft" })
    expect(report.view_comparison?.to).toMatchObject({ view: "dev" })
    expect(defaultSummary).toMatchObject({
      riskRating: "medium",
      totalFindings: 1,
      counts: { critical: 0, high: 0, medium: 1, low: 0, info: 0 },
      blocked: false,
      blockOn: "critical",
    })
    expect(mediumSummary.blocked).toBe(true)
    expect(mediumSummary.blockingFindings).toHaveLength(1)
  })

  test("#given real 0.23 review --view fixture #when calling client.review with details and riskProfile #then arguments and report parse cleanly", async () => {
    // given
    const fixture = readFixture("review-view-json.txt", "0.23")
    const { client, requests } = clientWith(() => exited(fixture))

    // when
    const report = await client.review({
      ...call,
      view: "feature-draft",
      riskProfile: ".atomic/risk.json",
      details: true,
    })
    const summary = summarizeAtomicReviewReport(report, "critical")

    // then
    expect(requests[0]?.args).toEqual([
      "review",
      "--json",
      "--view=feature-draft",
      "--risk-profile=.atomic/risk.json",
      "--details",
    ])
    expect(report.schema_version).toBe(3)
    expect(summary.totalFindings).toBe(1)
    expect(summary.counts.medium).toBe(1)
    expect(summary.blocked).toBe(false)
  })

  test("#given unpaired from or to #when calling review or reviewHtml #then invalid_input is thrown without spawning", async () => {
    // given
    const { client, requests } = clientWith(() => exited("{}"))

    // when
    const fromOnly = await rejection(client.review({ ...call, from: "feature-draft" }))
    const toOnly = await rejection(client.reviewHtml({ ...call, to: "dev" }))

    // then
    expect(fromOnly.code).toBe("invalid_input")
    expect(toOnly.code).toBe("invalid_input")
    expect(requests).toHaveLength(0)
  })

  test("#given reviewHtml #when called on 0.23 #then it passes --html --no-open and optional --output", async () => {
    // given
    const { client, requests } = clientWith(() => exited("<!doctype html><html><body>review</body></html>"))

    // when
    const html = await client.reviewHtml({
      ...call,
      from: "feature-draft",
      to: "dev",
      output: "/tmp/review.html",
    })

    // then
    expect(html).toContain("<html>")
    expect(requests[0]?.args).toEqual([
      "review",
      "--html",
      "--no-open",
      "--output=/tmp/review.html",
      "--from=feature-draft",
      "--to=dev",
    ])
  })

  test("#given reviewPublish #when called with dryRun #then it passes --source --dry-run and never --approve or --identity", async () => {
    // given
    const { client, requests } = clientWith(() =>
      exited(JSON.stringify({ review_id: "REV-1", source_intent: "INT-1", dry_run: true, status: "preview" })),
    )

    // when
    const result = await client.reviewPublish({
      ...call,
      source: "INT-1",
      change: "HASH123",
      findings: "findings.json",
      dryRun: true,
    })

    // then
    expect(result).toMatchObject({ review_id: "REV-1", source_intent: "INT-1", dry_run: true })
    expect(requests[0]?.args).toEqual([
      "review",
      "publish",
      "--json",
      "--source=INT-1",
      "--change=HASH123",
      "--findings=findings.json",
      "--dry-run",
    ])
    expect(requests[0]?.args).not.toContain("--approve")
    expect(requests[0]?.args).not.toContain("--identity")
  })

  test("#given Atomic 0.22.1 #when calling review, reviewHtml, or reviewPublish #then version_unsupported is thrown without spawning", async () => {
    // given
    const { client, requests } = clientWith(() => exited("{}"), V022)

    // when
    const err1 = await rejection(client.review({ ...call, view: "dev" }))
    const err2 = await rejection(client.reviewHtml({ ...call, view: "dev" }))
    const err3 = await rejection(client.reviewPublish({ ...call, source: "INT-1" }))

    // then
    expect([err1.code, err2.code, err3.code]).toEqual([
      "version_unsupported",
      "version_unsupported",
      "version_unsupported",
    ])
    expect(requests).toHaveLength(0)
  })
})

describe("semantic review operations, slow-status hint, and human-assisted review", () => {
  const scope = { cwd: call.cwd, repository: call.cwd, view: "dev" }

  test("#given atomic_vcs review and atomic_intent publish_review #when executed and classified #then mutation flags and payloads match contract", async () => {
    // given
    let invalidated = 0
    const fixture = readFixture("review-from-to-json.txt", "0.23")
    const { client, requests } = clientWith((request) => {
      if (request.args[0] === "review" && request.args[1] === "--json") return exited(fixture)
      if (request.args[0] === "review" && request.args[1] === "--html") return exited("<html>ok</html>")
      if (request.args[0] === "review" && request.args[1] === "publish") {
        return exited(
          JSON.stringify({ review_id: "REV-2", source_intent: "INT-2", dry_run: request.args.includes("--dry-run") }),
        )
      }
      return exited("", 1, "unexpected")
    })
    const ops = createAtomicOperations({
      client,
      context: {
        search: async () => {
          throw new Error("unused")
        },
        invalidate: () => {
          invalidated += 1
        },
      },
      sessionId: "ses-review",
    })

    // when
    const jsonResult = (await ops.execute({
      tool: "atomic_vcs",
      input: { operation: "review", from: "feature-draft", to: "dev" },
      scope,
    })) as { report: { purpose: string }; auditSummary: { totalFindings: number } }
    const htmlResult = (await ops.execute({
      tool: "atomic_vcs",
      input: { operation: "review", from: "feature-draft", to: "dev", html: true },
      scope,
    })) as { html: string }
    const dryPublish = await ops.execute({
      tool: "atomic_intent",
      input: { operation: "publish_review", intent_id: "INT-2", dry_run: true },
      scope,
    })
    const livePublish = await ops.execute({
      tool: "atomic_intent",
      input: { operation: "publish_review", intent_id: "INT-2" },
      scope,
    })

    // then
    expect(jsonResult.report.purpose).toBe("local_view_comparison_review")
    expect(jsonResult.auditSummary.totalFindings).toBe(1)
    expect(htmlResult.html).toBe("<html>ok</html>")
    expect(dryPublish).toMatchObject({ review_id: "REV-2", dry_run: true })
    expect(livePublish).toMatchObject({ review_id: "REV-2", dry_run: false })
    expect(invalidated).toBe(1)
    expect(atomicOperationMutates("atomic_vcs", { operation: "review", view: "dev" })).toBe(false)
    expect(
      atomicOperationMutates("atomic_intent", { operation: "publish_review", intent_id: "INT-2", dry_run: true }),
    ).toBe(false)
    expect(atomicOperationMutates("atomic_intent", { operation: "publish_review", intent_id: "INT-2" })).toBe(true)
    expect(
      requests.every((request) => !request.args.includes("--approve") && !request.args.includes("--identity")),
    ).toBe(true)
  })

  test("#given atomic_intent publish_review with approve flag #when executed #then strict schema rejects it without spawning", async () => {
    // given
    const { client, requests } = clientWith(() => exited("{}"))
    const ops = createAtomicOperations({
      client,
      context: {
        search: async () => {
          throw new Error("unused")
        },
        invalidate: () => undefined,
      },
      sessionId: "ses-review",
    })

    // when
    const error = await rejection(
      ops.execute({
        tool: "atomic_intent",
        input: { operation: "publish_review", intent_id: "INT-2", approve: true },
        scope,
      }),
    )

    // then
    expect(error.code).toBe("invalid_input")
    expect(requests).toHaveLength(0)
  })

  test("#given slow atomic_vcs status #when duration exceeds threshold #then slow_status_hint suggests .atomicignore", async () => {
    // given
    const statusJson = readFixture("status-json.txt")
    const { client } = clientWith(() => exited(statusJson))
    let clock = 0
    const fastOps = createAtomicOperations({
      client,
      context: {
        search: async () => {
          throw new Error("unused")
        },
        invalidate: () => undefined,
      },
      sessionId: "ses-fast",
      slowStatusThresholdMs: 5000,
      now: () => (clock += 50),
    })
    let slowClock = 0
    const slowOps = createAtomicOperations({
      client,
      context: {
        search: async () => {
          throw new Error("unused")
        },
        invalidate: () => undefined,
      },
      sessionId: "ses-slow",
      slowStatusThresholdMs: 5000,
      now: () => {
        const value = slowClock
        slowClock += 6200
        return value
      },
    })

    // when
    const fast = (await fastOps.execute({ tool: "atomic_vcs", input: { operation: "status" }, scope })) as Record<
      string,
      unknown
    >
    const slow = (await slowOps.execute({ tool: "atomic_vcs", input: { operation: "status" }, scope })) as Record<
      string,
      unknown
    >

    // then
    expect(fast.slow_status_hint).toBeUndefined()
    expect(typeof slow.slow_status_hint).toBe("string")
    expect(String(slow.slow_status_hint)).toContain(".atomicignore")
  })

  test("#given Atomic 0.23 #when prepareHumanAssistedReview runs #then it prefers atomic review --html --no-open over triage review --html", async () => {
    // given
    const triage = JSON.parse(readFixture("triage-review-json.txt"))
    triage.findings = []
    const { client, requests } = clientWith((request) => {
      if (request.args[0] === "triage" && request.args[1] === "review") return exited(JSON.stringify(triage))
      if (request.args[0] === "review" && request.args[1] === "--html") return exited("<html>native</html>")
      return exited("", 1, `unexpected ${request.args.join(" ")}`)
    }, V023)

    // when
    const report = await prepareHumanAssistedReview(client, {
      ...call,
      review: "urn:atomic:intent:01M8PQV12ZG909FDEE1MANAR7A",
      reviewer: "alice",
    })

    // then
    try {
      expect(report.kind).toBe("human_assisted")
      const htmlRequest = requests.find((r) => r.args[0] === "review")
      expect(htmlRequest?.args.slice(0, 3)).toEqual(["review", "--html", "--no-open"])
      expect(htmlRequest?.args).toContain(`--from=${triage.inputs.feature}`)
      expect(htmlRequest?.args).toContain(`--to=${triage.inputs.target}`)
      expect(requests.some((r) => r.args[0] === "triage" && r.args.includes("--html"))).toBe(false)
    } finally {
      await rm(dirname(report.html), { recursive: true, force: true })
    }
  })
})
