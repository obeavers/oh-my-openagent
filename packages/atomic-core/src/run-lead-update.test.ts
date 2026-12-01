import { afterEach, beforeEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { AtomicClient } from "./client"
import { workspaceCommands } from "./client-workspace"
import { updateRunLead } from "./run-lead-update"
import type { WorkspaceStore } from "./workspace-store"

const state = "3NFBH64KCL4BASOFGCB5XN4PRVXJ5WWFLCB4EG6AZ7N3C7P3GZAQ"
const hash = "ZIXZY6J4TPMGJ42DDIVBZIZYHBARCM4WB5GRD3RC6DKHHFAGZBFA"
const uid = "01M8MPAE7ZDYEP01N1WTNT6S2H"
const intentKey = "REPO::lead::1"
let temp = ""
beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "run-lead-")))
})
afterEach(async () => {
  await rm(temp, { recursive: true, force: true })
})

async function harness(paths: readonly string[], eol: "\n" | "\r\n") {
  const repository = join(temp, "repo")
  const sandboxes = join(temp, "sandboxes")
  const base = join(sandboxes, "omo-run-r1")
  const cwd = join(base, "tree")
  await mkdir(cwd, { recursive: true })
  const files: [string, string][] = []
  for (const path of paths) {
    await mkdir(dirname(join(cwd, path)), { recursive: true })
    await writeFile(join(cwd, path), path)
    files.push([path, `file:0:${createHash("sha256").update(path).digest("hex")}`])
  }
  const run = { id: "r1", owner: "s1", intent: intentKey, lead: "dev", state, hashes: [hash], files }
  await writeFile(join(base, "run.json"), JSON.stringify(run))
  await writeFile(join(cwd, ".atomic-sandbox"), JSON.stringify({ canonical: repository, view: "omo-run-r1" }))
  const intentDir = join(repository, ".vault", "intents", uid)
  await mkdir(intentDir, { recursive: true })
  const intentFile = ["---", "kind: feature", "---", "", `:::task{#${uid}-1 status=open}`, "Ship it.", ":::", ""].join(
    eol,
  )
  await writeFile(join(intentDir, "intent.md"), intentFile)
  const bodies: string[] = []
  const client = {
    [workspaceCommands]: {
      async updateRunRefs(call: { body: string }) {
        bodies.push(call.body)
      },
    },
    async viewList() {
      return {
        repository_root: repository,
        current_view: "dev",
        views: [{ name: "omo-run-r1", scope: "draft", parent: "dev", state, change_count: 1 }],
      }
    },
    async log() {
      return [{ hash, state }]
    },
    async status({ cwd: at }: { cwd: string }) {
      return at === cwd
        ? { repository_root: cwd, view: "omo-run-r1", state, clean: true, entries: [] }
        : { repository_root: repository, view: "dev", state, clean: true, entries: [] }
    },
    async intentShow() {
      return {
        "@id": `urn:atomic:intent:${uid}`,
        humanKey: intentKey,
        view: "dev",
        status: "in_progress",
        hasTask: [{ touchesFile: bodies.length ? [...paths] : [] }],
      }
    },
  } as unknown as AtomicClient
  const store = { roots: { repository, sandboxes } } as WorkspaceStore
  return { client, store, bodies }
}

test("#given a CRLF intent file with trailing spaces on task fences #when the lead is updated #then Atomic receives quoted file references", async () => {
  // given
  const h = await harness(["plain.txt"], "\r\n")
  const intentPath = join(h.store.roots.repository, ".vault", "intents", uid, "intent.md")
  await writeFile(
    intentPath,
    ["---", "kind: feature", "---", "", `:::task{#${uid}-1 status=open}  `, "Ship it.", ":::  ", ""].join("\r\n"),
  )

  // when
  await updateRunLead(h.client, h.store, "r1")

  // then
  expect(h.bodies).toEqual([
    `\r\n:::task{#${uid}-1 status=open}  \r\nShip it.\r\n::file-ref{path="plain.txt"}\r\n:::  \r\n`,
  ])
})

test.each([
  ["spaces, @ and brackets", ["dir with space/a@b[1].txt"], "\n"],
  ["a CRLF intent file", ["plain.txt"], "\r\n"],
] as const)(
  "#given %s #when the lead is updated #then Atomic receives quoted file references",
  async (_, paths, eol) => {
    // given
    const h = await harness(paths, eol)

    // when
    await updateRunLead(h.client, h.store, "r1")

    // then
    const refs = paths.map((path) => `::file-ref{path="${path}"}${eol}`).join("")
    expect(h.bodies).toEqual([`${eol}:::task{#${uid}-1 status=open}${eol}Ship it.${eol}${refs}:::${eol}`])
  },
)

test("#given a path a directive cannot quote #when the lead is updated #then nothing is written", async () => {
  // given
  const h = await harness(["brace{name}.txt"], "\n")

  // when
  const update = updateRunLead(h.client, h.store, "r1")

  // then
  await expect(update).rejects.toMatchObject({ code: "operation_indeterminate" })
  expect(h.bodies).toEqual([])
})
