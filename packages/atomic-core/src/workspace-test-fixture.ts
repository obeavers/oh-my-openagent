import { randomUUID } from "node:crypto"
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import ready from "./__fixtures__/0.22.1/workspace-ready.json"
import { createAtomicClient } from "./client"
import type { LifecycleRun } from "./client-workspace"
import type { AtomicSpawn, AtomicSpawnOutcome } from "./process"
import { createAtomicWorkspaceService } from "./workspace"

const change = "D25TSLVNRATJWUXCVLNGFHKXPSQMKHS62SL2EX63OS67O64XQZIA"
const base = "ZIXZY6J4TPMGJ42DDIVBZIZYHBARCM4WB5GRD3RC6DKHHFAGZBFA"
const baseState = "3NFBH64KCL4BASOFGCB5XN4PRVXJ5WWFLCB4EG6AZ7N3C7P3GZAQ"
const promotedState = "SX3MKMWIGYN2IPHF4HQN4KNEROIM7SQNDSTJHUAMKOCUJWI4NHQQ"
const intent = "CANO::gate-b-lead::1"
const output = (value: unknown): AtomicSpawnOutcome => ({
  kind: "exited",
  exitCode: 0,
  stdout: typeof value === "string" ? value : JSON.stringify(value),
  stderr: "",
})
const failure = (stderr: string): AtomicSpawnOutcome => ({ kind: "exited", exitCode: 1, stdout: "", stderr })
type Branch = {
  readonly dir: string
  readonly name: string
  readonly hashes: string[]
  run?: LifecycleRun
  released?: boolean
}

export async function workspaceFixture() {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "atomic-workspace-")))
  const home = join(temp, "home")
  const repository = join(temp, "repo")
  await Promise.all([mkdir(home), mkdir(repository)])
  const target: Branch = { dir: repository, name: "dev", hashes: [base] }
  const branches = new Map([[target.name, target]])
  const faults = {
    dirty: false,
    badMarker: false,
    owner: "alive" as "alive" | "dead" | "unknown",
    failCreate: false,
    failBegin: false,
    failDelete: false,
    failRenew: false,
    insert: "ok",
    verdict: "ready",
    finalVerdict: "ready",
    orphan: false,
    leaseExpired: false,
  }
  let reviews = 0
  let inserts = 0
  const state = (branch: Branch) => (branch.hashes.includes(change) ? promotedState : baseState)
  const spawn: AtomicSpawn = async ({ cwd, args }) => {
    const branch = [...branches.values()].find((item) => item.dir === cwd) ?? target
    const flag = (name: string) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
    const last = args.at(-1) ?? ""
    const command = args.slice(0, 2).join(" ")
    if (args[0] === "status") {
      return output({
        schema_version: 1,
        repository_root: branch.dir,
        view: branch.released ? target.name : branch.name,
        state: state(branch.released ? target : branch),
        clean: !faults.dirty,
        needs_reindex: false,
        stale_index_count: 0,
        entries: faults.dirty ? [{ path: "dirty", code: "?", status: "untracked", details: null }] : [],
      })
    }
    if (command === "intent list") {
      return output([
        { id: intent, status: "in_progress", kind: "feature", title: "Fixture", attested: "", verifies: "" },
      ])
    }
    if (command === "view list") {
      return output({
        schema_version: 1,
        source: "local",
        repository_root: cwd,
        remote: null,
        current_view: branch.name,
        views: [...branches.values()].map((item) => ({
          name: item.name,
          current: item === branch,
          scope: item === target ? "shared" : "draft",
          parent: item === target ? null : "dev",
          change_count: item.hashes.length,
          own_change_count: 0,
          inherited_change_count: item.hashes.length,
          state: state(item),
          set_id: null,
        })),
      })
    }
    if (args[0] === "log") {
      const hashes = branches.get(flag("view") ?? branch.name)?.hashes ?? []
      return output(
        hashes.map((hash, sequence) => ({
          hash,
          sequence,
          state: state(branch),
          message: "",
          timestamp: "",
          is_tagged: false,
        })),
      )
    }
    if (args[0] === "change") {
      return output({
        hash: last,
        hunks: [{ hunk_type: "FileAdd", path: "turn.txt" }],
        dependencies: [],
        message: "",
        timestamp: "",
        has_provenance: true,
      })
    }
    if (command === "sandbox create") {
      if (faults.failCreate) return failure("create interrupted")
      const dir = flag("dest") ?? ""
      const member = { dir, name: last, hashes: [...target.hashes] }
      await cp(target.dir, dir, { recursive: true })
      await writeFile(
        join(dir, ".atomic-sandbox"),
        JSON.stringify({ canonical: faults.badMarker ? home : repository, view: last }),
      )
      branches.set(last, member)
      return output("")
    }
    if (args[0] === "agent" && args[1] === "lifecycle") {
      const member = [...branches.values()].find((item) => item.run?.run_id === flag("run-id"))
      switch (args[2]) {
        case "begin": {
          if (faults.failBegin) return failure("begin interrupted")
          const created = branches.get(flag("view") ?? "")
          if (created === undefined) return failure("missing sandbox")
          created.run = {
            run_id: randomUUID(),
            owner_agent: "omo",
            owner_session_id: flag("session") ?? "",
            executor_agent: "pi",
            work_item_id: intent,
            view: created.name,
            workdir: created.dir,
            expires_at: 1795902576,
          }
          return output(created.run)
        }
        case "renew":
          return faults.failRenew || member?.run === undefined ? failure("renew interrupted") : output(member.run)
        case "end": {
          if (member?.run === undefined) return failure("missing lifecycle")
          const run = member.run
          delete member.run
          return output({ ended: true, lifecycle: run })
        }
        case "status": {
          const lifecycles = [...branches.values()].flatMap((item) => (item.run === undefined ? [] : [item.run]))
          return output({
            active: !faults.leaseExpired && lifecycles.length > 0,
            interrupted: faults.leaseExpired,
            stale_lifecycles: faults.leaseExpired ? lifecycles : [],
            turns: [],
            lifecycles: faults.leaseExpired ? [] : lifecycles,
          })
        }
      }
    }
    if (command === "triage review") {
      const verdict = ++reviews % 2 === 0 ? faults.finalVerdict : faults.verdict
      return output({
        ...ready,
        verdict,
        inputs: { ...ready.inputs, feature: last },
        findings: faults.orphan
          ? [
              {
                code: "ORPHAN_CHANGE",
                severity: "warn",
                focus: change,
                message: "Orphan",
                remedy: "Add the file reference.",
                suggested_query: "intent files",
              },
            ]
          : [],
      })
    }
    if (command === "insert preview") return output("Changes that would be inserted (1)")
    if (command === "view switch" && branch !== target && last === target.name) {
      branch.released = true
      return output("")
    }
    if (command === "insert change" && last === "--help") return output("<CHANGES>... --to-view --deps=false")
    if (command === "insert change") {
      inserts++
      if (faults.insert === "timeout") return { kind: "timeout" }
      if (faults.insert === "conflict") return failure("✗ atomic:CONFLICT: conflicting change")
      if (last !== change || flag("deps") !== "false") return failure("unreviewed insertion")
      if (faults.insert !== "missing-hash") target.hashes.unshift(change)
      await writeFile(join(repository, "turn.txt"), faults.insert === "wrong-file" ? "wrong\n" : "synthetic fixture\n")
      return output("")
    }
    if (command === "view delete") {
      if (faults.failDelete) return failure("view deletion interrupted")
      return branches.get(last)?.released && branches.delete(last) ? output("") : failure("wrong view")
    }
    throw new Error(`Unhandled Atomic command: ${args.join(" ")}`)
  }
  const version = { major: 0, minor: 22, patch: 1, text: "0.22.1" }
  const client = createAtomicClient({ executable: "/test/atomic", spawn, environment: {}, version })
  const service = await createAtomicWorkspaceService({
    home,
    authorization: {
      kind: "ready",
      client,
      version,
      repositoryRoot: repository,
      currentView: "dev",
      identity: "present",
      compatibility: "supported",
      hookInstalledAgents: [],
      executable: "/test/atomic",
      capabilities: { mutations: true, recording: true },
    },
    recorderHealthy: () => true,
    warn: () => undefined,
    invalidateContext: () => undefined,
    ownerProbe: { pidAlive: () => faults.owner },
  })
  return {
    temp,
    home,
    repository,
    intent,
    faults,
    service,
    client,
    branches,
    insertCount: () => inserts,
    ids: () => [...branches.keys()].filter((name) => name !== "dev"),
    prepare: (sessionId = "lead") =>
      service.prepare({
        cwd: repository,
        sourceView: "dev",
        targetView: "dev",
        sessionId,
        executor: "pi",
        workItem: intent,
        leaseSeconds: 3600,
      }),
    async writeChange(id: string) {
      const member = branches.get(id)
      if (member === undefined) throw new Error("Missing fixture view")
      member.hashes.unshift(change)
      await writeFile(join(member.dir, "turn.txt"), "synthetic fixture\n")
    },
    async dispose() {
      await service.shutdown(async () => undefined)
      await rm(temp, { recursive: true, force: true })
    },
  }
}
