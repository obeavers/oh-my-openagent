import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"

import { OmoAtomicSettingsSchema } from "@oh-my-opencode/omo-config-core"

import { createReplaySpawn, exited, readFixture } from "./__fixtures__/replay-spawn"
import { AtomicError, runAtomicGitBridge } from "./index"
import type { AtomicSpawnRequest } from "./process"

const tempDirs: string[] = []
const DRAFT = "atomic-0123456789abcdef0123456789abcdef"

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeExecutable(directory: string, name: string): void {
  mkdirSync(directory, { recursive: true })
  const path = join(directory, name)
  writeFileSync(path, "#!/bin/sh\n")
  chmodSync(path, 0o755)
}

function layout() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "atomic-core-git-bridge-")))
  tempDirs.push(root)
  const repository = join(root, "repo")
  mkdirSync(join(repository, ".git"), { recursive: true })
  const bin = join(root, "trusted", "bin")
  makeExecutable(bin, "atomic")
  makeExecutable(bin, "git")
  return { repository, bin, home: join(root, "home") }
}

type GitState = { readonly currentBranch: string; readonly existing: readonly string[] }

function bridgeSpawn(repository: string, git: GitState) {
  return createReplaySpawn((request: AtomicSpawnRequest) => {
    if (basename(request.executable) === "git") {
      switch (request.args[0]) {
        case "rev-parse":
          return exited(`${repository}\n`)
        case "check-ref-format":
          return exited("")
        case "symbolic-ref":
          return exited(`refs/heads/${git.currentBranch}\n`)
        case "show-ref":
          return exited("", git.existing.includes(request.args.at(-1) ?? "") ? 0 : 1)
        default:
          return exited("", 2)
      }
    }
    const argv = request.args.join(" ")
    if (argv === "--version") return exited(readFixture("version.txt"))
    if (argv.endsWith("--dry-run")) return exited(readFixture("git-import-preview.txt"))
    if (argv.startsWith("git import")) return exited(readFixture("git-import.txt"))
    if (argv.startsWith("git shim verify")) return exited(readFixture("git-shim-verify.txt"))
    if (argv.startsWith("git shim publish")) return exited(readFixture("git-shim-publish.txt"))
    return exited("", 2)
  })
}

function settings(bridge: boolean) {
  return OmoAtomicSettingsSchema.parse({ enabled: true, git_bridge: { enabled: bridge } })
}

function options(input: ReturnType<typeof layout>, spawn: ReturnType<typeof bridgeSpawn>["spawn"], bridge = true) {
  return {
    cwd: input.repository,
    home: input.home,
    policy: { settings: settings(bridge), authorized: true },
    spawn,
    environment: { PATH: input.bin },
    platform: "darwin" as const,
  }
}

function atomicArgv(requests: readonly AtomicSpawnRequest[]) {
  return requests.filter((request) => basename(request.executable) === "atomic").map((request) => request.args)
}

async function rejection(promise: Promise<unknown>): Promise<AtomicError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  if (!(error instanceof AtomicError)) throw new Error(`expected an AtomicError, got ${String(error)}`)
  return error
}

describe("runAtomicGitBridge", () => {
  test.each<[string, { readonly bridge: boolean; readonly authorized: boolean }]>([
    ["the bridge is off", { bridge: false, authorized: true }],
    ["only a project layer enabled Atomic", { bridge: true, authorized: false }],
  ])(
    "#given %s #when any operation is requested #then it is unauthorized and nothing is spawned",
    async (_, policy) => {
      // given
      const fixture = layout()
      const { spawn, requests } = bridgeSpawn(fixture.repository, { currentBranch: "main", existing: [] })
      const base = options(fixture, spawn, policy.bridge)

      // when
      const error = await rejection(
        runAtomicGitBridge(
          { ...base, policy: { ...base.policy, authorized: policy.authorized } },
          { operation: "preview" },
        ),
      )

      // then
      expect(error.code).toBe("unauthorized")
      expect(requests).toHaveLength(0)
    },
  )

  test.each<[string, Record<string, unknown>]>([
    ["no confirmation", { operation: "import" }],
    ["confirm false", { operation: "import", confirm: false }],
    ["a view outside the workspace namespace", { operation: "publish", view: "main", branch: "bridge/out" }],
  ])(
    "#given an import or publish request with %s #when run #then it is rejected before any spawn",
    async (_, input) => {
      // given
      const fixture = layout()
      const { spawn, requests } = bridgeSpawn(fixture.repository, { currentBranch: "main", existing: [] })

      // when
      const error = await rejection(runAtomicGitBridge(options(fixture, spawn), input))

      // then
      expect([error.code, error.sideEffectsPossible]).toEqual(["invalid_input", false])
      expect(requests).toHaveLength(0)
    },
  )

  test("#given a Git repository #when previewing #then only the dry run is spawned and the report is typed", async () => {
    // given
    const fixture = layout()
    const { spawn, requests } = bridgeSpawn(fixture.repository, { currentBranch: "main", existing: [] })

    // when
    const preview = await runAtomicGitBridge(options(fixture, spawn), { operation: "preview" })

    // then
    expect(preview).toEqual({ branch: "main", commits: 2 })
    expect(atomicArgv(requests)).toEqual([["--version"], ["git", "import", "--no-color", "--with-crdt", "--dry-run"]])
  })

  test("#given explicit confirmation #when importing #then the previewed branch is imported and both receipts return", async () => {
    // given
    const fixture = layout()
    const { spawn, requests } = bridgeSpawn(fixture.repository, { currentBranch: "main", existing: [] })

    // when
    const result = await runAtomicGitBridge(options(fixture, spawn), { operation: "import", confirm: true })

    // then
    expect(result).toEqual({ preview: { branch: "main", commits: 2 }, imported: { branch: "main", commits: 2 } })
    expect(atomicArgv(requests).at(-1)).toEqual(["git", "import", "--no-color", "--with-crdt", "--branch=main"])
  })

  test.each<[string, GitState, string]>([
    ["the current Git branch", { currentBranch: "feature", existing: [] }, "feature"],
    ["an existing Git branch", { currentBranch: "main", existing: ["refs/heads/bridge/out"] }, "bridge/out"],
  ])("#given the target is %s #when publishing #then it is refused without publishing", async (_, git, branch) => {
    // given
    const fixture = layout()
    const { spawn, requests } = bridgeSpawn(fixture.repository, git)

    // when
    const error = await rejection(
      runAtomicGitBridge(options(fixture, spawn), { operation: "publish", view: DRAFT, branch }),
    )

    // then
    expect([error.code, error.sideEffectsPossible]).toEqual(["invalid_input", false])
    expect(atomicArgv(requests)).toEqual([["--version"]])
  })

  test("#given a new branch and an unregistered workspace id #when publishing #then ownership is refused before publishing", async () => {
    // given
    const fixture = layout()
    mkdirSync(fixture.home, { recursive: true })
    const { spawn, requests } = bridgeSpawn(fixture.repository, { currentBranch: "main", existing: [] })

    // when
    const error = await rejection(
      runAtomicGitBridge(options(fixture, spawn), { operation: "publish", view: DRAFT, branch: "bridge/out" }),
    )

    // then
    expect([error.code, error.sideEffectsPossible]).toEqual(["ownership_mismatch", false])
    expect(atomicArgv(requests)).toEqual([["--version"]])
  })

  test("#given a degraded Atomic 0.24.0 binary #when importing with confirmation #then capability probe runs and import succeeds", async () => {
    // given
    const fixture = layout()
    const { spawn, requests } = createReplaySpawn((request: AtomicSpawnRequest) => {
      const argv = request.args.join(" ")
      if (argv === "--version") return exited("atomic 0.24.0\n")
      if (argv === "git import --help")
        return exited("usage: atomic git import [OPTIONS]\n  --branch <B>\n  --dry-run\n")
      if (argv.endsWith("--dry-run")) return exited(readFixture("git-import-preview.txt"))
      if (argv.startsWith("git import")) return exited(readFixture("git-import.txt"))
      return exited("", 2)
    })

    // when
    const result = await runAtomicGitBridge(options(fixture, spawn), { operation: "import", confirm: true })

    // then
    expect(result).toEqual({ preview: { branch: "main", commits: 2 }, imported: { branch: "main", commits: 2 } })
    expect(atomicArgv(requests)).toContainEqual(["git", "import", "--help"])
  })

  test("#given a mixed-case Path environment variable #when publishing #then git is still resolved", async () => {
    // given
    const fixture = layout()
    mkdirSync(fixture.home, { recursive: true })
    const { spawn } = bridgeSpawn(fixture.repository, { currentBranch: "main", existing: [] })
    const base = options(fixture, spawn)

    // when
    const error = await rejection(
      runAtomicGitBridge(
        { ...base, environment: { Path: fixture.bin } },
        { operation: "publish", view: DRAFT, branch: "bridge/out" },
      ),
    )

    // then: git checkout succeeded and reached ownership check (not binary_missing)
    expect(error.code).toBe("ownership_mismatch")
  })

  test("#given an unregistered omo-run view #when publishing #then input validation passes and ownership check refuses before publishing", async () => {
    // given
    const fixture = layout()
    mkdirSync(fixture.home, { recursive: true })
    const { spawn, requests } = bridgeSpawn(fixture.repository, { currentBranch: "main", existing: [] })

    // when
    const error = await rejection(
      runAtomicGitBridge(options(fixture, spawn), {
        operation: "publish",
        view: "omo-run-unregistered-1",
        branch: "bridge/out",
      }),
    )

    // then
    expect([error.code, error.sideEffectsPossible]).toEqual(["ownership_mismatch", false])
    expect(atomicArgv(requests)).toEqual([["--version"]])
  })
})
