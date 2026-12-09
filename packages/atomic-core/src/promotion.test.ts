import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { readFixture } from "./__fixtures__/replay-spawn"
import { OmoAtomicSettingsSchema } from "@oh-my-opencode/omo-config-core"
import { promoteWorkspace, summarizeTriageReview } from "./promotion"
import { configuredSandboxHandoff } from "./workspace-sandbox-handoff"
import { workspaceRoots } from "./workspace-paths"
import { openWorkspaceStore } from "./workspace-store"
import { workspaceFixture } from "./workspace-test-fixture"

let fixture: Awaited<ReturnType<typeof workspaceFixture>>
beforeEach(async () => {
  fixture = await workspaceFixture()
})
afterEach(async () => {
  await fixture.dispose()
})

async function settledMember() {
  const { descriptor } = await fixture.prepare()
  const id = descriptor.workspace_id
  await fixture.writeChange(id)
  return fixture.service.stop(id, async () => undefined)
}

async function disjointMembers() {
  await writeFile(join(fixture.repository, "turn.txt"), "first\nmiddle\nlast\n")
  const { descriptor: first } = await fixture.prepare("first")
  const { descriptor: last } = await fixture.prepare("last")
  await fixture.recordLine(first.workspace_id, 0, "first edit")
  await fixture.recordLine(last.workspace_id, 2, "last edit")
  await fixture.service.stop(first.workspace_id, async () => undefined)
  await fixture.service.stop(last.workspace_id, async () => undefined)
  expect((await fixture.service.promote(first.workspace_id)).kind).toBe("promoted")
  return last
}

test.each([
  ["builtin_conforming", false, "conforming", "promoted", 1],
  ["builtin_violating", false, "violating", "publication_blocked", 0],
  ["custom_conforming", true, "conforming", "promoted", 1],
  ["custom_violating", true, "violating", "publication_blocked", 0],
] as const)(
  "handles %s publication policy (custom shapes=%s) as %s",
  async (_label, customShapes, publication, kind, inserted) => {
    // given
    const member = await settledMember()
    if (customShapes) {
      await mkdir(join(fixture.repository, ".atomic", "shapes"), { recursive: true })
    }
    fixture.faults.publication = publication

    // when
    const result = await fixture.service.promote(member.workspace_id)

    // then
    expect(result.kind).toBe(kind)
    expect(fixture.validations).toEqual([{ cwd: member.sandbox_dir, reviews: 1 }])
    expect(fixture.insertCount()).toBe(inserted)
    if (publication === "violating") {
      const report = JSON.parse(readFixture("query-validate-publication-violation-json.txt"))
      expect(result).toMatchObject({ violations: report.results, report, descriptor: { phase: "stopped" } })
      await expect(stat(join(fixture.repository, "turn.txt"))).rejects.toMatchObject({ code: "ENOENT" })
      expect(await readFile(join(member.sandbox_dir, "turn.txt"), "utf8")).toBe("synthetic fixture\n")
    }
  },
)

test("promotes disjoint changes to the same file from two sandboxes", async () => {
  // given
  const last = await disjointMembers()
  // when
  const result = await fixture.service.promote(last.workspace_id)
  // then
  expect(result.kind).toBe("promoted")
  expect(await readFile(join(fixture.repository, "turn.txt"), "utf8")).toBe("first edit\nmiddle\nlast edit\n")
})

test("does not mistake an unrecorded edit after stop for a projected sibling change", async () => {
  // given
  const last = await disjointMembers()
  await writeFile(join(last.sandbox_dir, "turn.txt"), "first\nunrecorded\nlast edit\n")
  // when
  await expect(fixture.service.promote(last.workspace_id)).rejects.toMatchObject({ code: "invalid_input" })
  // then
  expect(fixture.insertCount()).toBe(1)
  expect(await readFile(join(last.sandbox_dir, "turn.txt"), "utf8")).toBe("first\nunrecorded\nlast edit\n")
})

for (const fault of ["orphan", "unknown", "blocked"] as const) {
  test(`blocks ${fault} triage without mutating either workspace`, async () => {
    // given
    const member = await settledMember()
    if (fault === "orphan") fixture.faults.orphan = true
    if (fault === "unknown") fixture.faults.verdict = "passes-in-a-future-version"
    if (fault === "blocked") fixture.faults.verdict = "blocked"
    // when
    const result = await fixture.service.promote(member.workspace_id)
    // then
    expect(result.kind).toBe("blocked")
    expect(fixture.insertCount()).toBe(0)
    await expect(stat(join(fixture.repository, "turn.txt"))).rejects.toMatchObject({ code: "ENOENT" })
    expect(await readFile(join(member.sandbox_dir, "turn.txt"), "utf8")).toBe("synthetic fixture\n")
  })
}

for (const fault of ["conflict", "conflict-output", "timeout", "missing-hash", "wrong-file"]) {
  test(`retains both views and forbids automatic retry after ${fault}`, async () => {
    // given
    const { workspace_id: id, sandbox_dir: tree } = await settledMember()
    fixture.faults.insert = fault
    // when
    await expect(fixture.service.promote(id)).rejects.toMatchObject({ code: "operation_indeterminate" })
    // then
    expect((await fixture.service.load(id)).phase).toBe("indeterminate")
    expect(await readFile(join(tree, "turn.txt"), "utf8")).toBe("synthetic fixture\n")
    expect([...fixture.branches.keys()]).toEqual(["dev", id])
    await expect(fixture.service.promote(id)).rejects.toMatchObject({ code: "invalid_input" })
    expect(fixture.insertCount()).toBe(1)
  })
}

test("#given a triage review with blocking orphan findings #when summarizeTriageReview runs #then it surfaces triage_code and structured findings", () => {
  // given
  const review = JSON.parse(readFixture("triage-review-json.txt"))

  // when
  const summary = summarizeTriageReview(review)

  // then
  expect(summary).toMatchObject({
    verdict: "blocked",
    feature: "lingering-forest-6f46",
    target: "dev",
    changes: 1,
    files: 2,
    findings_block: 2,
    findings_warn: 0,
    findings_info: 0,
    triage_code: "ORPHAN_CHANGE",
  })
  expect(summary.findings.map((finding) => finding.code)).toEqual(["ORPHAN_CHANGE", "PUBLICATION_GATE"])
})

test("#given isolation handoff settings #when configuredSandboxHandoff resolves #then remote or oci is selected and both together fail closed", () => {
  // given
  const base = OmoAtomicSettingsSchema.parse({ enabled: true }).isolation
  const disabled = { ...base, enabled: false, remote: { ...base.remote, enabled: true } }
  const remote = { ...base, enabled: true, remote: { ...base.remote, enabled: true } }
  const oci = { ...base, enabled: true, oci: { ...base.oci, enabled: true, out_dir: "/tmp/oci" } }
  const both = {
    ...base,
    enabled: true,
    remote: { ...base.remote, enabled: true },
    oci: { ...base.oci, enabled: true, out_dir: "/tmp/oci" },
  }

  // when / then
  expect(configuredSandboxHandoff(base)).toBeUndefined()
  expect(configuredSandboxHandoff(disabled)).toBeUndefined()
  expect(configuredSandboxHandoff(remote)).toEqual({ kind: "remote" })
  expect(configuredSandboxHandoff(remote, { agentDid: "did:key:zTest" })).toEqual({
    kind: "remote",
    agentDid: "did:key:zTest",
  })
  expect(configuredSandboxHandoff(oci)).toEqual({ kind: "oci" })
  expect(() => configuredSandboxHandoff(both)).toThrow(
    "Enable either atomic.isolation.remote or atomic.isolation.oci, not both.",
  )
})

test.each([
  ["reviewed", "promoted", 1],
  ["unreviewed", "blocked", 0],
] as const)("handles %s closure additions as %s", async (closure, kind, inserted) => {
  // given
  const member = await settledMember()
  fixture.faults.closure = closure
  // when
  const result = await fixture.service.promote(member.workspace_id)
  // then
  expect(result.kind).toBe(kind)
  expect(fixture.insertCount()).toBe(inserted)
})

test("rejects an unsettled workspace without affecting completed or later workspaces", async () => {
  // given
  const first = await settledMember()
  const { descriptor: running } = await fixture.prepare("next")
  const last = await settledMember()
  const { client, home, repository } = fixture
  const store = await openWorkspaceStore(await workspaceRoots({ home, repository }))
  expect((await promoteWorkspace({ client, store, invalidate: () => undefined }, first)).kind).toBe("promoted")
  // when
  await expect(fixture.service.promote(running.workspace_id)).rejects.toMatchObject({ code: "invalid_input" })
  // then
  expect((await fixture.service.load(first.workspace_id)).phase).toBe("promoted")
  expect((await fixture.service.load(last.workspace_id)).phase).toBe("stopped")
  expect(await readFile(join(fixture.repository, "turn.txt"), "utf8")).toBe("synthetic fixture\n")
})

test("interrupted insertion blocks a later cooperating promotion", async () => {
  // given
  const first = await settledMember()
  const next = await settledMember()
  const stateRoot = join(fixture.home, ".omo", "atomic", "state")
  const [key] = await readdir(stateRoot)
  if (!key) throw new Error("Missing repository state")
  await writeFile(join(stateRoot, key, `${first.workspace_id}.json`), JSON.stringify({ ...first, phase: "promoting" }))
  // when
  await expect(fixture.service.promote(next.workspace_id)).rejects.toMatchObject({ code: "operation_indeterminate" })
  // then
  expect(fixture.insertCount()).toBe(0)
})

test("#given Atomic 0.23 with audit.block_on=medium and a medium finding #when promoting #then promotion returns audit_blocked without inserting", async () => {
  // given
  const baseIsolation = OmoAtomicSettingsSchema.parse({ enabled: true }).isolation
  const v023 = await workspaceFixture({
    version: { major: 0, minor: 23, patch: 0, text: "0.23.0" },
    isolation: {
      ...baseIsolation,
      audit: { enabled: true, block_on: "medium" },
    },
  })
  try {
    v023.faults.reviewReport = JSON.parse(readFixture("review-from-to-json.txt", "0.23"))
    const { descriptor } = await v023.prepare()
    await v023.writeChange(descriptor.workspace_id)
    const stopped = await v023.service.stop(descriptor.workspace_id, async () => undefined)

    // when
    const result = await v023.service.promote(stopped.workspace_id)

    // then
    expect(result.kind).toBe("audit_blocked")
    if (result.kind === "audit_blocked") {
      expect(result.auditSummary.blocked).toBe(true)
      expect(result.auditSummary.blockOn).toBe("medium")
      expect(result.auditSummary.counts.medium).toBe(1)
      expect(result.descriptor.phase).toBe("stopped")
    }
    expect(v023.insertCount()).toBe(0)
  } finally {
    await v023.dispose()
  }
})

test("#given Atomic 0.23 with audit.block_on=critical and a medium finding #when promoting #then promotion succeeds with auditSummary attached", async () => {
  // given
  const baseIsolation = OmoAtomicSettingsSchema.parse({ enabled: true }).isolation
  const v023 = await workspaceFixture({
    version: { major: 0, minor: 23, patch: 0, text: "0.23.0" },
    isolation: {
      ...baseIsolation,
      audit: { enabled: true, block_on: "critical" },
    },
  })
  try {
    v023.faults.reviewReport = JSON.parse(readFixture("review-from-to-json.txt", "0.23"))
    const { descriptor } = await v023.prepare()
    await v023.writeChange(descriptor.workspace_id)
    const stopped = await v023.service.stop(descriptor.workspace_id, async () => undefined)

    // when
    const result = await v023.service.promote(stopped.workspace_id)

    // then
    expect(result.kind).toBe("promoted")
    if (result.kind === "promoted") {
      expect(result.auditSummary).toMatchObject({
        riskRating: "medium",
        totalFindings: 1,
        blocked: false,
        blockOn: "critical",
      })
    }
    expect(v023.insertCount()).toBe(1)
  } finally {
    await v023.dispose()
  }
})

test("#given Atomic 0.23 with audit disabled #when promoting #then promotion succeeds without auditSummary", async () => {
  // given
  const baseIsolation = OmoAtomicSettingsSchema.parse({ enabled: true }).isolation
  const v023 = await workspaceFixture({
    version: { major: 0, minor: 23, patch: 0, text: "0.23.0" },
    isolation: {
      ...baseIsolation,
      audit: { enabled: false, block_on: "medium" },
    },
  })
  try {
    v023.faults.reviewReport = JSON.parse(readFixture("review-from-to-json.txt", "0.23"))
    const { descriptor } = await v023.prepare()
    await v023.writeChange(descriptor.workspace_id)
    const stopped = await v023.service.stop(descriptor.workspace_id, async () => undefined)

    // when
    const result = await v023.service.promote(stopped.workspace_id)

    // then
    expect(result.kind).toBe("promoted")
    if (result.kind === "promoted") {
      expect(result.auditSummary).toBeUndefined()
    }
    expect(v023.insertCount()).toBe(1)
  } finally {
    await v023.dispose()
  }
})

test("#given an integrated 0.23 run #when finishRunDetailed evaluates audit #then medium blocks under block_on=medium and passes under block_on=critical", async () => {
  // given
  const baseIsolation = OmoAtomicSettingsSchema.parse({ enabled: true }).isolation
  const v023 = await workspaceFixture({
    version: { major: 0, minor: 23, patch: 0, text: "0.23.0" },
    isolation: {
      ...baseIsolation,
      audit: { enabled: true, block_on: "medium" },
    },
  })
  try {
    v023.faults.reviewReport = JSON.parse(readFixture("review-from-to-json.txt", "0.23"))
    const binding = {
      cwd: v023.repository,
      sessionId: "lead",
      workItem: v023.intent,
      runId: "audit-run",
      promotion: "on_success" as const,
    }
    await v023.service.createRun(binding)
    const child = await v023.service.prepare({
      ...binding,
      sessionId: "worker",
      recorderSessionId: "lead",
      executor: "pi",
      leaseSeconds: 60,
    })
    const id = child.descriptor.workspace_id
    await v023.writeChange(id)
    await v023.service.stop(id, async () => undefined)
    await v023.service.integrate(id)

    // when: default isolation.audit.block_on = medium blocks run promotion
    const blocked = await v023.service.finishRunDetailed({ ...binding, workspaces: [id], explicit: true })
    expect(blocked).toMatchObject({
      status: "review_required",
      reason: "audit_blocked",
      auditSummary: { blocked: true, blockOn: "medium", totalFindings: 1 },
    })
    expect(v023.insertCount()).toBe(1)

    // when: per-call override with block_on = critical allows run promotion with auditSummary
    const promoted = await v023.service.finishRunDetailed({
      ...binding,
      workspaces: [id],
      explicit: true,
      audit: { enabled: true, block_on: "critical" },
    })

    // then
    expect(promoted).toMatchObject({
      status: "promoted",
      auditSummary: { blocked: false, blockOn: "critical", riskRating: "medium", totalFindings: 1 },
    })
    expect(v023.insertCount()).toBe(2)
  } finally {
    await v023.dispose()
  }
})
