import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, readFile, readdir, rename, stat, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { OmoAtomicSettingsSchema } from "@oh-my-opencode/omo-config-core"
import { createAtomicMutationLock } from "./mutation-lock"
import type { AtomicWorkspaceDescriptor } from "./workspace-descriptor"
import { digest, workspaceRoots } from "./workspace-paths"
import { workspaceFixture } from "./workspace-test-fixture"

let fixture: Awaited<ReturnType<typeof workspaceFixture>>
beforeEach(async () => {
  fixture = await workspaceFixture()
})
afterEach(async () => {
  await fixture.dispose()
})

const state = () => join(fixture.home, ".omo", "atomic", "state", digest(fixture.repository))

test("keeps private metadata in HOME when a user selects an external sandbox root", async () => {
  // given
  const sandboxRoot = join(fixture.temp, "external")
  const input = { home: fixture.home, repository: fixture.repository, sandboxRoot }
  // when
  const roots = await workspaceRoots(input)
  // then
  expect(roots.sandboxes).toBe(join(sandboxRoot, digest(fixture.repository)))
  expect(roots.state).toBe(state())
  await expect(workspaceRoots({ ...input, sandboxRoot: join(fixture.repository, "nested") })).rejects.toMatchObject({
    code: "unsafe_path",
  })
})

test("retains a native end receipt without certifying it for a different child session", async () => {
  // given
  const { descriptor } = await fixture.prepare("worker")
  await fixture.writeChange(descriptor.workspace_id)
  // when
  const stopped = fixture.service.stop(descriptor.workspace_id, async () => undefined, "sibling")
  // then
  await expect(stopped).rejects.toMatchObject({ code: "operation_indeterminate" })
  expect(await fixture.service.load(descriptor.workspace_id)).toMatchObject({
    phase: "indeterminate",
    lifecycle_ended: true,
    lifecycle_receipt: { views: [descriptor.view] },
  })
})
const stop = (id: string) => fixture.service.stop(id, async () => undefined)
const adopt = (id: string) =>
  fixture.service.adopt(id, { owner: { host: { pid: process.pid } }, sessionId: "lead", executor: "pi" })

test("disabled remote and OCI allocate local workspaces without probing", async () => {
  // given
  const settings = OmoAtomicSettingsSchema.parse({})
  const local = await workspaceFixture({ isolation: settings.isolation })
  try {
    // when
    const results = await Promise.all([
      local.prepare("remote-child", { kind: "remote", agentDid: "did:key:zChild" }),
      local.prepare("oci-child", { kind: "oci" }),
    ])
    // then
    for (const result of results) {
      expect(Object.keys(result).sort()).toEqual(["cwd", "descriptor"])
      expect(result.descriptor.phase).toBe("running")
    }
    expect(local.sandboxRequests).toEqual([])
  } finally {
    await local.dispose()
  }
})

test.each([
  ["remote", "remote_sandbox"],
  ["oci", "oci_stage"],
] as const)("unsupported %s fails admission before allocating a view", async (kind, capability) => {
  // given
  const settings = OmoAtomicSettingsSchema.parse({
    isolation: { remote: { enabled: true }, oci: { enabled: true, out_dir: fixture.home } },
  })
  const local = await workspaceFixture({ isolation: settings.isolation })
  local.faults.sandboxUnavailable = true
  try {
    // when
    await expect(local.prepare("child", { kind })).rejects.toMatchObject({
      code: "version_unsupported",
      message: expect.stringContaining(capability),
      sideEffectsPossible: false,
    })
    // then
    expect(local.ids()).toEqual([])
    expect(local.sandboxRequests.map(({ args }) => args.at(-1))).toEqual(["--help"])
  } finally {
    await local.dispose()
  }
})

test.each([["did:key:zChild"], [undefined]] as const)(
  "remote grants only the child view with the bounded lease and DID %s",
  async (agentDid) => {
    // given
    const settings = OmoAtomicSettingsSchema.parse({
      isolation: { remote: { enabled: true, ttl_seconds: 7200, capabilities: ["view.read", "view.submit"] } },
    })
    const local = await workspaceFixture({ isolation: settings.isolation })
    try {
      // when
      const allocated = await local.prepare("child", { kind: "remote", agentDid })
      // then
      const descriptor = allocated.descriptor
      expect(allocated).toMatchObject({
        handoff: { kind: "remote", pointer: { view: descriptor.view, token: "<redacted bearer token>" } },
      })
      expect(local.sandboxRequests.map(({ args }) => args)).toEqual([
        ["sandbox", "open", "--help"],
        ["sandbox", "materialize", "--help"],
        [
          "sandbox",
          "open",
          "--no-color",
          "--ttl=3600",
          ...(agentDid === undefined ? [] : [`--acting-as=${agentDid}`]),
          "--capability=view.read",
          "--capability=view.submit",
          "--",
          descriptor.view,
        ],
      ])
      expect(local.sandboxRequests.at(-1)?.environment["ATOMIC_SERVICE"]).toBe("reactor")
      expect(await local.service.load(descriptor.workspace_id)).not.toHaveProperty("handoff")
    } finally {
      await local.dispose()
    }
  },
)

test("OCI handoff stages the child over its source under the configured directory", async () => {
  // given
  const out = join(fixture.home, "oci")
  const settings = OmoAtomicSettingsSchema.parse({ isolation: { oci: { enabled: true, out_dir: out } } })
  const local = await workspaceFixture({ isolation: settings.isolation })
  try {
    // when
    const allocated = await local.prepare("child", { kind: "oci" })
    // then
    const { descriptor } = allocated
    const directory = join(out, descriptor.workspace_id)
    expect(allocated).toMatchObject({
      handoff: { kind: "oci", layout: { directory, base: "dev", view: descriptor.view } },
    })
    expect((await stat(join(directory, "index.json"))).isFile()).toBe(true)
  } finally {
    await local.dispose()
  }
})

async function simulatePriorOwner(descriptor: AtomicWorkspaceDescriptor, hostname?: string) {
  const path = join(descriptor.base_dir, ".omo-isolation-owner.json")
  const marker = JSON.parse(await readFile(path, "utf8"))
  const host = { pid: process.pid + 1, start_identity: null }
  const bytes = JSON.stringify({ ...marker, host, ...(hostname === undefined ? {} : { hostname }) })
  await writeFile(path, bytes)
  const previous = { ...descriptor, owner: { host: { pid: host.pid } }, owner_marker_hash: digest(bytes) }
  await writeFile(join(state(), `${descriptor.workspace_id}.json`), JSON.stringify(previous))
  return previous
}

for (const status of ["alive", "unknown", "foreign"] as const) {
  test(`adoption refuses a ${status} prior owner without modifying its workspace`, async () => {
    // given
    const { descriptor } = await fixture.prepare()
    const prior = await simulatePriorOwner(descriptor, status === "foreign" ? "other-host.invalid" : undefined)
    fixture.faults.owner = status === "foreign" ? "dead" : status
    // when
    await expect(adopt(descriptor.workspace_id)).rejects.toMatchObject({ code: "ownership_mismatch" })
    // then
    expect(await fixture.service.load(descriptor.workspace_id)).toEqual(prior)
    expect(await readFile(join(descriptor.base_dir, ".omo-isolation-owner.json")).then(digest)).toBe(
      prior.owner_marker_hash,
    )
  })
}

for (const lifecycle of ["active", "ended", "interrupted-adoption"] as const) {
  test(`adopts a dead owner's workspace with an ${lifecycle} lifecycle`, async () => {
    // given
    const { descriptor } = await fixture.prepare()
    const id = descriptor.workspace_id
    if (lifecycle === "ended") await stop(id)
    const prior = await simulatePriorOwner(await fixture.service.load(id))
    fixture.faults.owner = "dead"
    if (lifecycle === "interrupted-adoption") {
      fixture.faults.failRenew = true
      await expect(adopt(id)).rejects.toBeInstanceOf(Error)
      const interrupted = await fixture.service.load(id)
      expect(interrupted.owner).toEqual(prior.owner)
      expect(await readFile(join(descriptor.base_dir, ".omo-isolation-owner.json")).then(digest)).toBe(
        interrupted.pending_adoption?.marker_hash,
      )
      fixture.faults.failRenew = false
    }
    // when
    const result = await adopt(id)
    // then
    expect(result).toMatchObject({
      kind: "resumed",
      cwd: descriptor.sandbox_dir,
      descriptor: {
        phase: "running",
        owner: { host: { pid: process.pid } },
      },
    })
    const updated = await fixture.service.setChild(id, { kind: "process", pid: 42 })
    expect(updated.pending_adoption).toBeUndefined()
    if (lifecycle === "ended") expect(updated.lifecycle_run_id).not.toBe(descriptor.lifecycle_run_id)
    else expect(updated.lifecycle_run_id).toBe(descriptor.lifecycle_run_id)
  })
}

for (const phase of [
  "allocating",
  "reviewing",
  "promoting",
  "promoted",
  "retained",
  "cleanup_pending",
  "cleaned",
  "indeterminate",
] as const) {
  test(`recovers ${phase} for settlement without resuming a child`, async () => {
    // given
    const { descriptor } = await fixture.prepare()
    const prior = await simulatePriorOwner({ ...descriptor, phase })
    fixture.faults.owner = "dead"
    // when
    const result = await adopt(descriptor.workspace_id)
    // then
    expect(result).toEqual({ kind: "settle_only", descriptor: prior })
  })
}

test("refuses a dirty input before allocating a sandbox or descriptor", async () => {
  // given
  fixture.faults.dirty = true
  // when
  await expect(fixture.prepare()).rejects.toMatchObject({ code: "invalid_input" })
  // then
  expect(await readdir(state())).toEqual(["journal"])
  expect(fixture.ids()).toEqual([])
})

test("allocates after the parent recording lane settles a dirty checkout", async () => {
  // given
  await fixture.dispose()
  fixture = await workspaceFixture({
    settleParent: async ({ sessionId }) => {
      fixture.faults.dirty = false
      return sessionId === "lead"
    },
  })
  fixture.faults.dirty = true
  // when
  const child = await fixture.prepare()
  // then
  expect(child.descriptor.phase).toBe("running")
})

for (const recovers of [false, true]) {
  test(`dependent admission ${recovers ? "recovers" : "refuses"} a missing predecessor projection`, async () => {
    // given
    const runId = "chain",
      sessionId = "lead",
      workItem = fixture.intent,
      cwd = fixture.repository
    const view = await fixture.service.createRun({ cwd, sessionId, workItem, runId })
    const prepare = (child: string, predecessorWorkspaces: string[] = []) =>
      fixture.service.prepare({
        cwd,
        sessionId: child,
        predecessorWorkspaces,
        recorderSessionId: sessionId,
        workItem,
        runId,
        executor: "pi",
        leaseSeconds: 3600,
      })
    const first = await prepare("first")
    await fixture.writeChange(first.descriptor.workspace_id)
    const stopped = await stop(first.descriptor.workspace_id)
    await fixture.service.integrate(first.descriptor.workspace_id)
    fixture.faults.rematerialize = recovers
    // when
    const second = prepare("second", [first.descriptor.workspace_id])
    // then
    expect(stopped.lifecycle_receipt?.change_hashes).toHaveLength(1)
    expect(fixture.branches.get(view)?.hashes).toContain(stopped.lifecycle_receipt?.change_hashes[0])
    expect(fixture.branches.get("dev")?.hashes).not.toContain(stopped.lifecycle_receipt?.change_hashes[0])
    if (recovers) expect(await readFile(join((await second).cwd, "turn.txt"), "utf8")).toBe("synthetic fixture\n")
    else await expect(second).rejects.toMatchObject({ code: "promotion_conflict" })
  })
}

test("an indeterminate child does not block independent admission from the unchanged draft", async () => {
  // given
  const binding = { cwd: fixture.repository, sessionId: "lead", workItem: fixture.intent, runId: "continue" }
  await fixture.service.createRun(binding)
  const prepare = (sessionId: string, predecessorWorkspaces: string[]) =>
    fixture.service.prepare({
      ...binding,
      sessionId,
      recorderSessionId: "lead",
      executor: "pi",
      leaseSeconds: 60,
      predecessorWorkspaces,
    })
  const id = (await prepare("C", [])).descriptor.workspace_id
  await fixture.writeChange(id)
  await stop(id)
  // when
  fixture.faults.insert = "timeout"
  await expect(fixture.service.integrate(id)).rejects.toBeInstanceOf(Error)
  // then
  expect((await fixture.service.load(id)).phase).toBe("indeterminate")
  await expect(prepare("D", [id])).rejects.toMatchObject({ code: "ownership_mismatch" })
  expect((await prepare("E", [])).descriptor.phase).toBe("running")
})

test("reconstructs the child receipt after a crash between exact insert and run checkpoint", async () => {
  // given an inserted change with only the pre-insert receipts left durable
  const binding = {
    cwd: fixture.repository,
    sessionId: "lead",
    workItem: fixture.intent,
    runId: "resume",
    promotion: "on_success" as const,
  }
  const view = await fixture.service.createRun(binding)
  const child = await fixture.service.prepare({
    ...binding,
    sessionId: "worker",
    recorderSessionId: "lead",
    executor: "pi",
    leaseSeconds: 60,
  })
  const id = child.descriptor.workspace_id
  const file = join(child.descriptor.base_dir, "..", view, "run.json")
  const before = await readFile(file, "utf8")
  await fixture.writeChange(id)
  const stopped = await stop(id)
  await fixture.service.integrate(id)
  await writeFile(file, before)
  await writeFile(
    join(state(), id + ".json"),
    JSON.stringify({ ...stopped, phase: "promoting", integration_before: stopped.base_state }),
  )
  // when
  const recovered = await fixture.service.integrate(id)
  // then
  expect(recovered.phase).toBe("integrated")
  expect(fixture.insertCount()).toBe(1)
  const finish = { ...binding, workspaces: [id] }
  fixture.faults.verdict = "blocked"
  expect(await fixture.service.finishRun(finish)).toBe("review_required")
  expect(fixture.insertCount()).toBe(1)
  await mkdir(join(fixture.repository, ".atomic", "shapes"), { recursive: true })
  fixture.faults.verdict = "ready"
  fixture.faults.publication = "violating"
  expect(await fixture.service.finishRun(finish)).toBe("review_required")
  expect(fixture.insertCount()).toBe(1)
  fixture.faults.publication = "conforming"
  expect(await fixture.service.finishRun(finish)).toBe("promoted")
  expect(await fixture.service.finishRun(finish)).toBe("promoted")
  expect(fixture.insertCount()).toBe(2)
})

test("a manual run verifies its children and leaves the lead view for the human", async () => {
  // given
  const binding = {
    cwd: fixture.repository,
    sessionId: "lead",
    workItem: fixture.intent,
    runId: "manual",
    promotion: "manual" as const,
  }
  await fixture.service.createRun(binding)
  const prepare = (sessionId: string) =>
    fixture.service.prepare({ ...binding, sessionId, recorderSessionId: "lead", executor: "pi", leaseSeconds: 60 })
  const id = (await prepare("worker")).descriptor.workspace_id
  await fixture.writeChange(id)
  const stopped = await stop(id)
  await fixture.service.integrate(id)
  const unsettled = (await prepare("sibling")).descriptor.workspace_id
  // when
  const finished = await fixture.service.finishRun({ ...binding, workspaces: [id] })
  // then
  expect(finished).toBe("manual")
  expect(fixture.insertCount()).toBe(1)
  expect(fixture.branches.get("dev")?.hashes).not.toContain(stopped.lifecycle_receipt?.change_hashes[0])
  await expect(fixture.service.finishRun({ ...binding, workspaces: [id, unsettled] })).rejects.toMatchObject({
    code: "ownership_mismatch",
  })
})

test.each([
  ["manual promotion", "manual" as const],
  ["omitted promotion", undefined],
])(
  "#given a run with %s #when finishRunDetailed is called with explicit=true #then it runs publication validation and promotes",
  async (_, promotion) => {
    // given
    const binding = {
      cwd: fixture.repository,
      sessionId: "lead",
      workItem: fixture.intent,
      runId: promotion === undefined ? "omitted-promo" : "explicit-manual",
      ...(promotion === undefined ? {} : { promotion }),
    }
    await fixture.service.createRun(binding)
    const child = await fixture.service.prepare({
      ...binding,
      sessionId: "worker",
      recorderSessionId: "lead",
      executor: "pi",
      leaseSeconds: 60,
    })
    const id = child.descriptor.workspace_id
    await fixture.writeChange(id)
    const stopped = await stop(id)
    await fixture.service.integrate(id)
    const request = { ...binding, workspaces: [id] }

    // when: without explicit, run stays manual
    const manual = await fixture.service.finishRunDetailed(request)
    expect(manual).toEqual({ status: "manual" })
    expect(fixture.insertCount()).toBe(1)

    // when: explicit=true hits publication violation first
    fixture.faults.publication = "violating"
    const blocked = await fixture.service.finishRunDetailed({ ...request, explicit: true })
    expect(blocked).toMatchObject({ status: "review_required", reason: "publication_blocked" })
    if (blocked.status === "review_required") {
      expect(blocked.violations?.length).toBeGreaterThan(0)
      expect(blocked.report?.conforms).toBe(false)
    }
    expect(fixture.insertCount()).toBe(1)

    // when: publication conforms and explicit=true promotes
    fixture.faults.publication = "conforming"
    const promoted = await fixture.service.finishRunDetailed({ ...request, explicit: true })

    // then
    expect(promoted).toEqual({ status: "promoted" })
    expect(fixture.insertCount()).toBe(2)
    expect(fixture.branches.get("dev")?.hashes).toContain(stopped.lifecycle_receipt?.change_hashes[0])
  },
)

for (const [fault, phase] of [
  ["failCreate", "allocating"],
  ["badMarker", "allocating"],
  ["failBegin", "created"],
] as const) {
  test(`persists ${phase} when ${fault} interrupts admission`, async () => {
    // given
    fixture.faults[fault] = true
    // when
    await expect(fixture.prepare()).rejects.toBeInstanceOf(Error)
    // then
    const [file] = (await readdir(state())).filter((entry) => entry.endsWith(".json"))
    if (file === undefined) throw new Error("Expected a recoverable descriptor")
    const descriptor = await fixture.service.load(file.slice(0, -5))
    expect(descriptor.phase).toBe(phase)
    expect(descriptor.lifecycle_run_id).toBeUndefined()
  })
}

test("refuses a child Stop that would record a sibling-only file deletion", async () => {
  // given
  const { descriptor } = await fixture.prepare()
  fixture.faults.phantomDeletion = true
  // when
  const attempt = fixture.service.acquireRecordingLock({
    checkout: descriptor.sandbox_dir,
    recordingVerb: "stop",
    timeoutMs: 500,
    signal: AbortSignal.timeout(1000),
  })
  // then
  await expect(attempt).rejects.toMatchObject({ code: "promotion_conflict" })
  expect((await fixture.service.load(descriptor.workspace_id)).lifecycle_ended).toBe(false)
})

test("locks independently attached services to the same canonical repository", async () => {
  // given
  const acquire = await createAtomicMutationLock({ home: fixture.home, repository: fixture.repository })
  const release = await acquire({ timeoutMs: 100 })
  // when
  try {
    await expect(
      fixture.service.acquireRecordingLock({
        checkout: fixture.repository,
        timeoutMs: 20,
        signal: AbortSignal.timeout(500),
      }),
    ).rejects.toMatchObject({ code: "lock_timeout" })
  } finally {
    release()
  }
  // then
  const unlocked = await acquire({ timeoutMs: 100 })
  unlocked()
})

for (const owner of ["unknown", "dead"] as const) {
  test(`retains unpromoted changes after owner liveness becomes ${owner}`, async () => {
    // given
    const { descriptor } = await fixture.prepare()
    const id = descriptor.workspace_id
    await fixture.writeChange(id)
    await stop(id)
    fixture.faults.owner = owner
    // when
    const result = await fixture.service.sweep()
    // then
    expect(result).toEqual([
      { kind: "retained", workspaceId: id, reason: owner === "dead" ? "unpromoted_changes" : "owner_unknown" },
    ])
    expect(await readFile(join(descriptor.sandbox_dir, "turn.txt"), "utf8")).toBe("synthetic fixture\n")
  })
}

test("an expired lifecycle with a dead owner does not authorize deleting its recorded work", async () => {
  // given
  const { descriptor } = await fixture.prepare()
  const id = descriptor.workspace_id
  await fixture.writeChange(id)
  fixture.faults.owner = "dead"
  fixture.faults.leaseExpired = true
  // when
  const result = await fixture.service.sweep()
  // then
  expect(result).toEqual([{ kind: "retained", workspaceId: id, reason: "lifecycle_not_ended" }])
  expect(fixture.ids()).toEqual([id])
  expect(await readFile(join(descriptor.sandbox_dir, "turn.txt"), "utf8")).toBe("synthetic fixture\n")
})

for (const tampering of ["symlink", "forged descriptor", "foreign host"] as const) {
  test(`refuses cleanup when ownership evidence is a ${tampering}`, async () => {
    // given
    const { descriptor } = await fixture.prepare()
    const id = descriptor.workspace_id
    await stop(id)
    fixture.faults.owner = "dead"
    const file = join(state(), `${id}.json`)
    const saved = await fixture.service.load(id)
    if (tampering === "symlink") {
      await rename(descriptor.sandbox_dir, `${descriptor.sandbox_dir}-saved`)
      await symlink(fixture.repository, descriptor.sandbox_dir)
    } else if (tampering === "forged descriptor") {
      await writeFile(file, JSON.stringify({ ...saved, sandbox_dir: fixture.repository }))
    } else {
      const markerFile = join(descriptor.base_dir, ".omo-isolation-owner.json")
      const marker = JSON.parse(await readFile(markerFile, "utf8"))
      const foreign = JSON.stringify({ ...marker, hostname: "foreign-host.invalid" })
      await writeFile(markerFile, foreign)
      await writeFile(file, JSON.stringify({ ...saved, owner_marker_hash: digest(foreign) }))
    }
    // when
    const result = await fixture.service.sweep()
    // then
    expect(result[0]?.kind).toBe("retained")
    expect(fixture.ids()).toEqual([id])
    expect((await stat(fixture.repository)).isDirectory()).toBe(true)
  })
}

test("resumes only the owned view deletion after the verified tree was removed", async () => {
  // given
  const { descriptor } = await fixture.prepare()
  const id = descriptor.workspace_id
  await stop(id)
  fixture.faults.owner = "dead"
  fixture.faults.failDelete = true
  expect((await fixture.service.cleanup(id)).kind).toBe("retained")
  expect((await fixture.service.load(id)).phase).toBe("cleanup_pending")
  await expect(stat(descriptor.sandbox_dir)).rejects.toMatchObject({ code: "ENOENT" })
  fixture.faults.failDelete = false
  // when
  const result = await fixture.service.cleanup(id)
  // then
  expect(result).toMatchObject({ kind: "cleaned", descriptor: { phase: "cleaned" } })
  expect(fixture.ids()).toEqual([])
})

test("#given an active workspace lease timer #when service.dispose is called #then it clears the timer and prevents further renewals", async () => {
  // given
  const timers: { callback: () => void; ms: number; active: boolean }[] = []
  const local = await workspaceFixture({
    setTimer: (callback, ms) => {
      const entry = { callback, ms, active: true }
      timers.push(entry)
      return entry
    },
    clearTimer: (handle) => {
      const entry = handle as { active: boolean }
      entry.active = false
    },
  })
  try {
    await local.prepare("worker")
    expect(timers.filter((entry) => entry.active)).toHaveLength(1)

    // when
    local.service.dispose()
    timers[0]?.callback()
    await Promise.resolve()

    // then
    expect(timers.filter((entry) => entry.active)).toHaveLength(0)
    expect(local.renewCount()).toBe(0)
    let caught: unknown
    try {
      await local.prepare("second")
    } catch (error) {
      caught = error
    }
    expect(caught).toMatchObject({ code: "cancelled" })
  } finally {
    await local.dispose()
  }
})
