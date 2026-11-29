import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AtomicClient } from "./client"
import { workspaceCommands } from "./client-workspace"
import { RunMergeConflict } from "./run-materialization"
import { previewOverlap } from "./run-overlap"
import type { WorkspaceStore } from "./workspace-store"

const state = "3NFBH64KCL4BASOFGCB5XN4PRVXJ5WWFLCB4EG6AZ7N3C7P3GZAQ"
const hash = "ZIXZY6J4TPMGJ42DDIVBZIZYHBARCM4WB5GRD3RC6DKHHFAGZBFA"
let root = ""
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "run-overlap-")))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function harness(options: { readonly listedRoot?: string; readonly conflict?: string }) {
  const calls: string[] = []
  let view = ""
  const repository = join(root, "repo")
  const commands = {
    async sandboxCreate(call: { view: string; destination: string }) {
      view = call.view
      calls.push(`create ${call.view}`)
      await mkdir(call.destination)
    },
    async rematerializeNewSandbox() {
      calls.push("rematerialize")
    },
    async insertRemediation() {
      calls.push("insert")
    },
    async conflicts() {
      return options.conflict ? [options.conflict] : []
    },
    async discardSandboxView(call: { view: string }) {
      calls.push(`release ${call.view}`)
    },
    async viewDelete(call: { cwd: string; view: string }) {
      calls.push(`delete ${call.view} from ${call.cwd}`)
    },
  }
  const client = {
    [workspaceCommands]: commands,
    async viewList() {
      return {
        repository_root: options.listedRoot ?? repository,
        views: [{ name: view, state, change_count: 1 }],
      }
    },
    async log() {
      return [{ hash, state }]
    },
    async status({ cwd }: { cwd: string }) {
      return { view, repository_root: cwd, state, clean: true, entries: [] }
    },
  } as unknown as AtomicClient
  const store = { roots: { sandboxes: join(root, "sandboxes") } } as WorkspaceStore
  const item = { repository_root: repository, view: "child" } as Parameters<typeof previewOverlap>[2]
  const target = {
    view: "omo-run-1",
    run: { state, hashes: [hash], lead: "dev", files: [] },
  } as unknown as Parameters<typeof previewOverlap>[3]
  return { calls, client, store, item, target, view: () => view, repository }
}

test("#given the remediation fork fails verification #when previewing overlap #then the view and sandbox are removed", async () => {
  // given
  const h = harness({ listedRoot: "/elsewhere" })
  await mkdir(h.store.roots.sandboxes)

  // when
  const outcome = previewOverlap(h.client, h.store, h.item, h.target, [hash])

  // then
  await expect(outcome).rejects.toMatchObject({ code: "ownership_mismatch" })
  expect(await readdir(h.store.roots.sandboxes)).toEqual([])
  expect(h.calls).toEqual([`create ${h.view()}`, "release omo-run-1", `delete ${h.view()} from ${h.repository}`])
})

test("#given a merge conflict #when previewing overlap #then the remediation checkout is kept for the conflict brief", async () => {
  // given
  const h = harness({ conflict: "a.txt:1:content" })
  await mkdir(h.store.roots.sandboxes)

  // when
  const error = await previewOverlap(h.client, h.store, h.item, h.target, [hash]).catch((e: unknown) => e)

  // then
  expect(error).toBeInstanceOf(RunMergeConflict)
  const checkout = (error as RunMergeConflict).checkout
  expect(checkout).toBe(join(h.store.roots.sandboxes, h.view(), "tree"))
  expect(await readdir(h.store.roots.sandboxes)).toEqual([h.view()])
  expect(h.calls.some((call) => call.startsWith("delete"))).toBe(false)
})

test("#given a clean preview #when previewing overlap #then the fork is released, deleted and removed", async () => {
  // given
  const h = harness({})
  await mkdir(h.store.roots.sandboxes)

  // when
  await previewOverlap(h.client, h.store, h.item, h.target, [hash])

  // then
  expect(await readdir(h.store.roots.sandboxes)).toEqual([])
  expect(h.calls.at(-2)).toBe("release omo-run-1")
  expect(h.calls.at(-1)).toBe(`delete ${h.view()} from ${h.repository}`)
})
