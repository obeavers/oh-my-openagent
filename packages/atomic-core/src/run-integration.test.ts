import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AtomicClient } from "./client"
import { workspaceCommands } from "./client-workspace"
import { integrateRunChild } from "./run-integration"
import { RunMergeConflict } from "./run-materialization"
import type { AtomicWorkspaceDescriptor } from "./workspace-descriptor"
import type { WorkspaceStore } from "./workspace-store"

const BASE_HASH = "ZIXZY6J4TPMGJ42DDIVBZIZYHBARCM4WB5GRD3RC6DKHHFAGZBFA"
const SIBLING_HASH = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
const CHILD_HASH = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"
const BASE_STATE = "3NFBH64KCL4BASOFGCB5XN4PRVXJ5WWFLCB4EG6AZ7N3C7P3GZAQ"
const SIBLING_STATE = "SX3MKMWIGYN2IPHF4HQN4KNEROIM7SQNDSTJHUAMKOCUJWI4NHQQ"
const CHILD_STATE = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC"
const MERGED_STATE = "DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD"
const WORKSPACE_ID = "atomic-0123456789abcdef0123456789abcdef"
const RUN_ID = "overlap-run"
const RUN_VIEW = `omo-run-${RUN_ID}`
const INTENT = "REPO::overlap::1"

let temp = ""
beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "run-integration-")))
})
afterEach(async () => {
  await rm(temp, { recursive: true, force: true })
})

function digestFile(content: string): string {
  return `file:0:${createHash("sha256").update(content).digest("hex")}`
}

async function setupOverlappingRun(options: { readonly previewConflict?: string } = {}) {
  const repository = join(temp, "repo")
  const sandboxes = join(temp, "sandboxes")
  const runBase = join(sandboxes, RUN_VIEW)
  const runCwd = join(runBase, "tree")
  const childBase = join(sandboxes, WORKSPACE_ID)
  const childCwd = join(childBase, "tree")
  await Promise.all([
    mkdir(repository, { recursive: true }),
    mkdir(runCwd, { recursive: true }),
    mkdir(childCwd, { recursive: true }),
  ])

  const siblingContent = "sibling edit\n"
  const childContent = "child edit\n"
  const mergedContent = "sibling edit\nchild edit\n"

  await writeFile(join(runCwd, "shared.txt"), siblingContent, { mode: 0o644 })
  await writeFile(join(runCwd, ".atomic-sandbox"), JSON.stringify({ canonical: repository, view: RUN_VIEW }))
  await writeFile(join(childCwd, "shared.txt"), childContent, { mode: 0o644 })
  await writeFile(join(childCwd, ".atomic-sandbox"), JSON.stringify({ canonical: repository, view: WORKSPACE_ID }))

  const runRecord = {
    id: RUN_ID,
    owner: "lead",
    intent: INTENT,
    lead: "dev",
    state: SIBLING_STATE,
    hashes: [SIBLING_HASH, BASE_HASH],
    history: [{ hashes: [SIBLING_HASH], before: [["shared.txt", "absent"]] }],
    files: [["shared.txt", digestFile(siblingContent)]],
  }
  await writeFile(join(runBase, "run.json"), JSON.stringify(runRecord))

  const descriptor: AtomicWorkspaceDescriptor = {
    schema_version: 1,
    provider: "atomic",
    workspace_id: WORKSPACE_ID,
    repository_root: repository,
    source_view: RUN_VIEW,
    target_view: RUN_VIEW,
    view: WORKSPACE_ID,
    base_dir: childBase,
    sandbox_dir: childCwd,
    relative_cwd: ".",
    owner: { host: { pid: process.pid } },
    session_id: "child",
    executor: "pi",
    work_item: INTENT,
    lease_seconds: 60,
    lifecycle_ended: true,
    lifecycle_receipt: {
      sessions: [
        {
          session_id: "child",
          agent_name: "pi",
          view: WORKSPACE_ID,
          turn_count: 1,
          status: "ended",
          change_hashes: [CHILD_HASH],
        },
      ],
      change_hashes: [CHILD_HASH],
      views: [WORKSPACE_ID],
    },
    base_state: BASE_STATE,
    run_id: RUN_ID,
    stopped_source: {
      state: CHILD_STATE,
      hashes: [CHILD_HASH, BASE_HASH],
      files: [["shared.txt", digestFile(childContent)]],
    },
    phase: "stopped",
    operation_id: "00000000-0000-4000-8000-000000000001",
  }

  let runIntegrated = false
  let previewView = ""
  let previewCwd = ""
  const calls: string[] = []
  const saved: AtomicWorkspaceDescriptor[] = []

  const commands = {
    async sandboxCreate(call: { view: string; destination: string }) {
      calls.push(`sandboxCreate:${call.view}`)
      previewView = call.view
      previewCwd = call.destination
      await mkdir(call.destination, { recursive: true })
      await writeFile(join(call.destination, "shared.txt"), siblingContent, { mode: 0o644 })
    },
    async rematerializeNewSandbox(call: { view: string }) {
      calls.push(`rematerialize:${call.view}`)
    },
    async insertRemediation(call: { view: string; hashes: readonly string[] }) {
      calls.push(`insertRemediation:${call.view}:${call.hashes.join(",")}`)
    },
    async conflicts(call: { cwd: string }) {
      if (call.cwd === previewCwd && options.previewConflict !== undefined) {
        return [options.previewConflict]
      }
      return []
    },
    async discardSandboxView(call: { view: string }) {
      calls.push(`discard:${call.view}`)
    },
    async viewDelete(call: { view: string }) {
      calls.push(`delete:${call.view}`)
    },
    async insertReviewed(call: { target: string; hashes: readonly string[] }) {
      calls.push(`insertReviewed:${call.target}:${call.hashes.join(",")}`)
      runIntegrated = true
      await writeFile(join(runCwd, "shared.txt"), mergedContent, { mode: 0o644 })
    },
  }

  const client = {
    [workspaceCommands]: commands,
    async viewList() {
      const views = [
        { name: "dev", scope: "shared", parent: null, state: BASE_STATE, change_count: 1 },
        {
          name: RUN_VIEW,
          scope: "draft",
          parent: "dev",
          state: runIntegrated ? MERGED_STATE : SIBLING_STATE,
          change_count: runIntegrated ? 3 : 2,
        },
        {
          name: WORKSPACE_ID,
          scope: "draft",
          parent: RUN_VIEW,
          state: CHILD_STATE,
          change_count: 2,
        },
      ]
      if (previewView.length > 0) {
        views.push({
          name: previewView,
          scope: "draft",
          parent: RUN_VIEW,
          state: SIBLING_STATE,
          change_count: 2,
        })
      }
      return { repository_root: repository, current_view: "dev", views }
    },
    async log(call: { view?: string }) {
      if (call.view === WORKSPACE_ID) {
        return [
          { hash: CHILD_HASH, state: CHILD_STATE },
          { hash: BASE_HASH, state: BASE_STATE },
        ]
      }
      if (call.view === RUN_VIEW) {
        return runIntegrated
          ? [
              { hash: CHILD_HASH, state: MERGED_STATE },
              { hash: SIBLING_HASH, state: SIBLING_STATE },
              { hash: BASE_HASH, state: BASE_STATE },
            ]
          : [
              { hash: SIBLING_HASH, state: SIBLING_STATE },
              { hash: BASE_HASH, state: BASE_STATE },
            ]
      }
      if (call.view === previewView) {
        return [
          { hash: SIBLING_HASH, state: SIBLING_STATE },
          { hash: BASE_HASH, state: BASE_STATE },
        ]
      }
      return [{ hash: BASE_HASH, state: BASE_STATE }]
    },
    async status(call: { cwd: string }) {
      if (call.cwd === runCwd) {
        return {
          repository_root: runCwd,
          view: RUN_VIEW,
          state: runIntegrated ? MERGED_STATE : SIBLING_STATE,
          clean: true,
          entries: [],
        }
      }
      if (call.cwd === childCwd) {
        return {
          repository_root: childCwd,
          view: WORKSPACE_ID,
          state: CHILD_STATE,
          clean: true,
          entries: [],
        }
      }
      if (call.cwd === previewCwd) {
        return {
          repository_root: previewCwd,
          view: previewView,
          state: SIBLING_STATE,
          clean: true,
          entries: [],
        }
      }
      return { repository_root: repository, view: "dev", state: BASE_STATE, clean: true, entries: [] }
    },
    async change(call: { hash: string }) {
      return {
        hash: call.hash,
        hunks: [{ hunk_type: "FileAdd", path: "shared.txt" }],
      }
    },
  } as unknown as AtomicClient

  const store = {
    roots: { repository, sandboxes, home: temp, state: temp, lock: temp },
    async save(next: AtomicWorkspaceDescriptor) {
      saved.push(next)
      return next
    },
  } as unknown as WorkspaceStore

  return { client, store, descriptor, calls, saved, sandboxes, previewView: () => previewView }
}

describe("integrateRunChild", () => {
  test("#given a non-queued child overlapping a sibling file with conflict #when integrating #then previewOverlap catches RunMergeConflict before mutating the run", async () => {
    // given
    const h = await setupOverlappingRun({ previewConflict: "shared.txt:1:content" })

    // when
    const caught = await integrateRunChild(h.client, h.store, h.descriptor).catch((error: unknown) => error)

    // then
    expect(caught).toBeInstanceOf(RunMergeConflict)
    const conflict = caught as RunMergeConflict
    expect(conflict.kind).toBe("conflict")
    expect(conflict.file).toBe("shared.txt")
    expect(conflict.checkout).toBe(join(h.sandboxes, h.previewView(), "tree"))
    expect(h.calls.some((call) => call.startsWith("insertRemediation:"))).toBe(true)
    expect(h.calls.some((call) => call.startsWith("insertReviewed:"))).toBe(false)
    expect(h.saved).toHaveLength(0)
  })

  test("#given a non-queued child overlapping a sibling file without conflict #when integrating #then previewOverlap cleans up and integration completes", async () => {
    // given
    const h = await setupOverlappingRun()

    // when
    const result = await integrateRunChild(h.client, h.store, h.descriptor)

    // then
    expect(result.phase).toBe("integrated")
    expect(h.calls.some((call) => call.startsWith("insertRemediation:"))).toBe(true)
    expect(h.calls.some((call) => call.startsWith("delete:omo-remediate-"))).toBe(true)
    expect(h.calls.some((call) => call.startsWith(`insertReviewed:${RUN_VIEW}:`))).toBe(true)
    expect(await readdir(h.sandboxes)).not.toContain(h.previewView())
  })
})
