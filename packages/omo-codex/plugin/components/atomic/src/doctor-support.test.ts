import { afterEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { inspectCodexAtomicAdoption } from "./doctor-support"

const dirs: string[] = []

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function makeTempDir(prefix: string) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

describe("Codex Atomic doctor adoption support", () => {
  test("#given a git repository with unignored .atomicignore and .atomic/ #when inspectCodexAtomicAdoption runs #then .atomicignore is excluded and .atomic/ is flagged alongside unrecorded tracked files", async () => {
    // given
    const repo = await makeTempDir("omo-codex-doctor-adoption-")
    execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" })
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "ignore" })
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo, stdio: "ignore" })
    await writeFile(join(repo, "README.md"), "# repo\n")
    await writeFile(join(repo, ".atomicignore"), "dist/\n")
    await mkdir(join(repo, ".atomic"), { recursive: true })
    await writeFile(join(repo, ".atomic", "config.toml"), "version = 1\n")
    execFileSync("git", ["add", "README.md"], { cwd: repo, stdio: "ignore" })
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" })

    const status = {
      schema_version: 1 as const,
      repository_root: repo,
      view: "main",
      state: "A".repeat(52),
      clean: false,
      needs_reindex: false,
      stale_index_count: 0,
      entries: [
        { code: "?", path: "README.md", status: "untracked", details: undefined },
        { code: "?", path: "scratch.txt", status: "untracked", details: undefined },
      ],
    }

    // when
    const report = await inspectCodexAtomicAdoption(repo, status)

    // then
    expect(report).toEqual({
      unrecordedCount: 1,
      exposedMetadata: [".atomic/"],
    })
  })

  test("#given a non-git directory #when inspectCodexAtomicAdoption runs #then it returns undefined", async () => {
    // given
    const dir = await makeTempDir("omo-codex-doctor-nongit-")
    const status = {
      schema_version: 1 as const,
      repository_root: dir,
      view: "main",
      state: "A".repeat(52),
      clean: true,
      needs_reindex: false,
      stale_index_count: 0,
      entries: [],
    }

    // when
    const report = await inspectCodexAtomicAdoption(dir, status)

    // then
    expect(report).toBeUndefined()
  })
})
