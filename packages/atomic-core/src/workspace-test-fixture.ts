import { randomUUID } from "node:crypto"
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { OmoAtomicSettings } from "@oh-my-opencode/omo-config-core"
import ready from "./__fixtures__/0.22.1/workspace-ready.json"
import { readFixture } from "./__fixtures__/replay-spawn"
import { createAtomicClient } from "./client"
import type { LifecycleRun } from "./client-workspace"
import type { AtomicSpawn, AtomicSpawnOutcome } from "./process"
import { createAtomicWorkspaceService } from "./workspace"
import type { AtomicWorkspaceHandoffRequest } from "./workspace-sandbox-handoff"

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
  readonly parent?: string
  run?: LifecycleRun
  recordingSession?: string
  released?: boolean
}

export async function workspaceFixture(
  options: {
    readonly isolation?: OmoAtomicSettings["isolation"]
    readonly version?: import("./contracts").AtomicVersion
    readonly settleParent?: (scope: { cwd: string; sessionId: string }) => Promise<boolean>
    readonly setTimer?: import("./workspace").AtomicWorkspaceOptions["setTimer"]
    readonly clearTimer?: import("./workspace").AtomicWorkspaceOptions["clearTimer"]
  } = {},
) {
  const { isolation, settleParent, setTimer, clearTimer } = options
  const temp = await realpath(await mkdtemp(join(tmpdir(), "atomic-workspace-")))
  const home = join(temp, "home")
  const repository = join(temp, "repo")
  await Promise.all([mkdir(home), mkdir(repository)])
  const target: Branch = { dir: repository, name: "dev", hashes: [base] }
  const branches = new Map([[target.name, target]])
  const patches = new Map<string, { line: number; value: string }>()
  const faults = {
    dirty: false,
    rematerialize: true,
    phantomDeletion: false,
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
    closure: "none" as "none" | "reviewed" | "unreviewed",
    publication: "conforming" as "conforming" | "violating",
    reviewReport: undefined as unknown,
    sandboxUnavailable: false,
  }
  const sandboxRequests: Parameters<AtomicSpawn>[0][] = []
  let hasConflicts = false
  let reviews = 0
  let inserts = 0
  let renews = 0
  const validations: { cwd: string; reviews: number }[] = []
  const state = (branch: Branch) =>
    branch.hashes.length > 2
      ? branch.hashes[0]
      : branch.hashes.length === 2
        ? branch.hashes[0] === change
          ? promotedState
          : branch.hashes[0]
        : baseState
  async function applyLine(dir: string, patch: { line: number; value: string }) {
    const path = join(dir, "turn.txt")
    const lines = (await readFile(path, "utf8")).split("\n")
    lines[patch.line] = patch.value
    await writeFile(path, lines.join("\n"))
  }
  const spawn: AtomicSpawn = async (request) => {
    const { cwd, args } = request
    const branch = [...branches.values()].find((item) => item.dir === cwd) ?? target
    const flag = (name: string) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
    const last = args.at(-1) ?? ""
    const command = args.slice(0, 2).join(" ")
    if (command === "query validate") {
      validations.push({ cwd, reviews })
      return faults.publication === "conforming"
        ? output(readFixture("query-validate-publication-json.txt"))
        : {
            kind: "exited",
            exitCode: 1,
            stdout: readFixture("query-validate-publication-violation-json.txt"),
            stderr: readFixture("query-validate-publication-violation.stderr.txt"),
          }
    }
    if (command === "sandbox open" || command === "sandbox materialize" || command === "sandbox stage") {
      sandboxRequests.push(request)
      if (args.includes("--help")) {
        if (faults.sandboxUnavailable) return failure("unsupported subcommand")
        return output(
          command === "sandbox open"
            ? "usage: atomic sandbox open <VIEW>\n  --ttl <SECS>\n  --acting-as <DID>\n  --capability <CAP>\n"
            : command === "sandbox materialize"
              ? "usage: atomic sandbox materialize\n  --prefix <PATH>\n"
              : "usage: atomic sandbox stage <VIEW>\n  --out <DIR>\n  --base <VIEW>\n",
        )
      }
      if (command === "sandbox open")
        return output(readFixture("sandbox-open.txt").replace('"dev"', JSON.stringify(last)))
      const out = flag("out")
      if (command === "sandbox stage" && out !== undefined) {
        await mkdir(out, { recursive: true })
        await writeFile(join(out, "index.json"), '{"schemaVersion":2}')
        return output(
          readFixture("sandbox-stage.txt")
            .replace("'member-b'", `'${last}'`)
            .replace("/tmp/atomic-qa/live-layout", out),
        )
      }
      throw new Error(`Unhandled workspace handoff: ${command}`)
    }
    if (command === "conflicts --short") return output(hasConflicts ? readFixture("conflicts-short.txt") : "")
    if (args[0] === "status") {
      const projectedSiblingEdit =
        branch !== target &&
        branch.hashes.some((hash) => patches.has(hash)) &&
        target.hashes.some((hash) => patches.has(hash) && !branch.hashes.includes(hash))
      return output({
        schema_version: 1,
        repository_root: branch.dir,
        view: branch.released ? target.name : branch.name,
        state: state(branch.released ? target : branch),
        clean: !faults.dirty && !projectedSiblingEdit && !faults.phantomDeletion,
        needs_reindex: false,
        stale_index_count: 0,
        entries: faults.phantomDeletion
          ? [{ path: "sibling.txt", code: "D", status: "deleted", details: null }]
          : faults.dirty
            ? [{ path: "dirty", code: "?", status: "untracked", details: null }]
            : projectedSiblingEdit
              ? [{ path: "turn.txt", code: "M", status: "modified", details: null }]
              : [],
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
        current_view: branch.released ? target.name : branch.name,
        views: [...branches.values()].map((item) => ({
          name: item.name,
          current: item === branch,
          scope: item === target ? "shared" : "draft",
          parent: item === target ? null : item.parent,
          change_count:
            item.hashes.length +
            (item === target
              ? 0
              : target.hashes.filter((hash) => patches.has(hash) && !item.hashes.includes(hash)).length),
          own_change_count: 0,
          inherited_change_count: item.hashes.length,
          state: state(item),
          set_id: null,
        })),
      })
    }
    if (args[0] === "log") {
      if (flag("path") === "sibling.txt") return output([])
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
      const parent = branches.get(flag("from") ?? "dev")
      if (!parent) return failure("unknown parent")
      const member = { dir, name: last, hashes: [...parent.hashes], parent: parent.name }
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
          renews += 1
          return faults.failRenew || member?.run === undefined ? failure("renew interrupted") : output(member.run)
        case "end": {
          if (member?.run === undefined) return failure("missing lifecycle")
          const run = member.run
          delete member.run
          const hashes = member.hashes.filter((hash) => !branches.get(member.parent ?? "dev")?.hashes.includes(hash))
          return output({
            ended: true,
            lifecycle: run,
            sessions: [
              {
                session_id: member.recordingSession ?? run.owner_session_id,
                agent_name: "pi",
                view: member.name,
                turn_count: 1,
                status: "ended",
                change_hashes: hashes,
              },
            ],
            change_hashes: hashes,
            views: [member.name],
          })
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
    if (args[0] === "review") {
      return output(
        faults.reviewReport ?? {
          schema_version: 5,
          purpose: "local_view_comparison_review",
          view_comparison: { files: [] },
        },
      )
    }
    if (command === "triage review") {
      reviews += 1
      const verdict = faults.verdict
      const source = branches.get(last)
      if (source === undefined) return failure("missing sandbox")
      const candidates = source.hashes.filter((hash) => !target.hashes.includes(hash))
      return output({
        ...ready,
        verdict,
        inputs: {
          ...ready.inputs,
          feature: last,
          view_merkle: state(source),
          candidate_changes: candidates,
          closure_additions: faults.closure === "reviewed" ? candidates : faults.closure === "unreviewed" ? [base] : [],
        },
        summary: { ...ready.summary, changes: candidates.length },
        changes: candidates.map((id) => ({ ...ready.changes[0], id })),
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
    if (command === "view switch" && branch.parent?.startsWith("omo-run-")) {
      const parent = branches.get(branch.parent)
      if (faults.rematerialize && last === branch.name && parent)
        await cp(join(parent.dir, "turn.txt"), join(branch.dir, "turn.txt"))
      return output("")
    }
    if (command === "view switch" && branch !== target && last === target.name) {
      branch.released = true
      return output("")
    }
    if (command === "insert change" && last === "--help") {
      return output("usage: atomic insert change [OPTIONS] <CHANGES>...\n  --to-view <VIEW>\n  --deps=false\n")
    }
    if (command === "insert change") {
      inserts++
      if (faults.insert === "timeout") return { kind: "timeout" }
      if (faults.insert === "conflict") return failure("✗ atomic:CONFLICT: conflicting change")
      const patch = patches.get(last)
      if (patch !== undefined && flag("deps") === "false") {
        target.hashes.unshift(last)
        await applyLine(repository, patch)
        return output("")
      }
      if (last !== change || flag("deps") !== "false") return failure("unreviewed insertion")
      if (faults.insert !== "missing-hash") branch.hashes.unshift(change)
      await writeFile(join(branch.dir, "turn.txt"), faults.insert === "wrong-file" ? "wrong\n" : "synthetic fixture\n")
      hasConflicts = faults.insert === "conflict-output"
      return output("")
    }
    if (command === "view delete") {
      if (faults.failDelete) return failure("view deletion interrupted")
      return branches.get(last)?.released && branches.delete(last) ? output("") : failure("wrong view")
    }
    throw new Error(`Unhandled Atomic command: ${args.join(" ")}`)
  }
  const version = options.version ?? { major: 0, minor: 22, patch: 1, text: "0.22.1" }
  const executable = join(temp, "atomic")
  const client = createAtomicClient({ executable, spawn, environment: {}, version })
  const service = await createAtomicWorkspaceService({
    home,
    sandboxRoot: isolation?.sandbox_root,
    isolation,
    authorization: {
      kind: "ready",
      client,
      version,
      repositoryRoot: repository,
      currentView: "dev",
      identity: "present",
      compatibility: "supported",
      hookInstalledAgents: [],
      executable,
      capabilities: { mutations: true, recording: true },
    },
    settleParent,
    setTimer,
    clearTimer,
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
    sandboxRequests,
    branches,
    insertCount: () => inserts,
    renewCount: () => renews,
    validations,
    ids: () => [...branches.keys()].filter((name) => name !== "dev"),
    prepare: (sessionId = "lead", handoff?: AtomicWorkspaceHandoffRequest) =>
      service.prepare({
        cwd: repository,
        sourceView: "dev",
        targetView: "dev",
        sessionId,
        executor: "pi",
        workItem: intent,
        leaseSeconds: 3600,
        handoff,
      }),
    async writeChange(id: string, recordingSession?: string) {
      const member = branches.get(id)
      if (member === undefined) throw new Error("Missing fixture view")
      member.recordingSession = recordingSession
      member.hashes.unshift(change)
      await writeFile(join(member.dir, "turn.txt"), "synthetic fixture\n")
    },
    async recordLine(id: string, line: number, value: string) {
      const member = branches.get(id)
      if (member === undefined) throw new Error("Missing fixture view")
      const hash = String.fromCharCode(65 + line).repeat(52)
      const patch = { line, value }
      patches.set(hash, patch)
      member.hashes.unshift(hash)
      await applyLine(member.dir, patch)
    },
    async dispose() {
      await service.shutdown(async () => undefined)
      await rm(temp, { recursive: true, force: true })
    },
  }
}
