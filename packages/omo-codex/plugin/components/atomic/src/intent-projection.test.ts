import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AtomicError } from "../../../../../atomic-core/src/index"
import { createCodexIntentProjection } from "./intent-projection"

const dirs: string[] = []

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function makeTempDir(prefix: string) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

describe("Codex Atomic intent projection", () => {
  test("#given an active boulder work with an intent_id #when projectActiveWorks runs #then intent items project idempotently into the plan file", async () => {
    // given
    const root = await makeTempDir("omo-codex-intent-proj-")
    const repo = join(root, "repo")
    const planDir = join(repo, ".omo", "plans")
    await mkdir(planDir, { recursive: true })
    const planPath = join(planDir, "feature.md")
    await writeFile(planPath, "# Feature Plan\n\n- [ ] Existing task\n", "utf8")
    await writeFile(
      join(repo, ".omo", "boulder.json"),
      JSON.stringify({
        schema_version: 2,
        active_work_id: "w1",
        works: {
          w1: {
            work_id: "w1",
            intent_id: "REPO::lead::1",
            active_plan: ".omo/plans/feature.md",
            plan_name: "feature",
            status: "active",
            started_at: "2026-08-24T00:00:00.000Z",
            session_ids: ["codex:ses-1"],
          },
        },
        active_plan: ".omo/plans/feature.md",
        plan_name: "feature",
        started_at: "2026-08-24T00:00:00.000Z",
        session_ids: ["codex:ses-1"],
      }),
      "utf8",
    )
    const projection = createCodexIntentProjection({
      cwd: repo,
      home: join(root, "home"),
      client: {
        async intentShow() {
          return {
            "@id": "REPO::lead::1",
            "@type": "Intent" as const,
            title: "Ship v0.23",
            kind: "feature",
            status: "in_progress",
            hasAcceptanceCriterion: [{ text: "Wire Codex projection", acStatus: "open" }],
          }
        },
      },
    })

    // when
    const first = await projection.projectActiveWorks()
    const afterFirst = await readFile(planPath, "utf8")
    const second = await projection.projectActiveWorks()
    const afterSecond = await readFile(planPath, "utf8")

    // then
    expect(first).toBe(1)
    expect(afterFirst).toContain("REPO::lead::1")
    expect(afterFirst).toContain("Wire Codex projection")
    expect(second).toBe(0)
    expect(afterSecond).toBe(afterFirst)
  })

  test("#given cwd equal to HOME #when projectActiveWorks runs #then it refuses without reading files", async () => {
    // given
    const home = await makeTempDir("omo-codex-intent-home-")
    let called = false
    const projection = createCodexIntentProjection({
      cwd: home,
      home,
      client: {
        async intentShow() {
          called = true
          throw new Error("should not be called")
        },
      },
      activeWorks: () => {
        called = true
        return []
      },
    })

    // when
    const updated = await projection.projectActiveWorks()

    // then
    expect(updated).toBe(0)
    expect(called).toBe(false)
  })

  test("#given intentShow raises an AtomicError #when projectActiveWorks runs twice #then it warns once per intent and code without throwing", async () => {
    // given
    const root = await makeTempDir("omo-codex-intent-err-")
    const repo = join(root, "repo")
    await mkdir(join(repo, ".omo"), { recursive: true })
    const warnings: Array<{ message: string; details: Record<string, string> }> = []
    const projection = createCodexIntentProjection({
      cwd: repo,
      home: join(root, "home"),
      client: {
        async intentShow() {
          throw new AtomicError("command_failed", { operation: "intent show", sideEffectsPossible: false })
        },
      },
      activeWorks: () => [{ intent_id: "REPO::lead::404", active_plan: ".omo/plans/missing.md", status: "active" }],
      warn: (message, details) => warnings.push({ message, details }),
    })

    // when
    const first = await projection.projectActiveWorks()
    const second = await projection.projectActiveWorks()

    // then
    expect(first).toBe(0)
    expect(second).toBe(0)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.details).toEqual({ intentId: "REPO::lead::404", code: "command_failed" })
  })
})
