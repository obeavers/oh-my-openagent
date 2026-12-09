import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  AtomicError,
  type DistillationLedger,
  type DistillationLedgerEntry,
} from "../../../../../atomic-core/src/index"
import {
  codexAtomicDistillInput,
  compactDistillationSummary,
  createCodexAtomicDistillation,
  discoverCodexDistillationCandidates,
  summarizeDistillationPlan,
} from "./distill"

const dirs: string[] = []

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function makeTempDir(prefix: string) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

function memoryLedger(initial: readonly DistillationLedgerEntry[] = []): DistillationLedger & {
  current(): readonly DistillationLedgerEntry[]
} {
  let entries: readonly DistillationLedgerEntry[] = [...initial]
  return {
    async read() {
      return entries
    },
    async write(next) {
      entries = [...next]
    },
    current() {
      return entries
    },
  }
}

describe("Codex Atomic distillation", () => {
  test("#given project notepads in .omo/notepads #when discoverCodexDistillationCandidates runs #then kinds map accurately and HOME is skipped", async () => {
    // given
    const root = await makeTempDir("omo-codex-distill-discover-")
    const repo = join(root, "repo")
    const planDir = join(repo, ".omo", "notepads", "alpha")
    await mkdir(planDir, { recursive: true })
    await writeFile(join(planDir, "decisions.md"), "Choose SQLite for WAL durability.\n")
    await writeFile(join(planDir, "learnings.md"), "Always ref:false timers.\n")
    await writeFile(join(planDir, "issues.md"), "Do not touch HOME/.omo.\n")
    await writeFile(join(planDir, "notes.md"), "General context.\n")
    await writeFile(join(planDir, "empty.md"), "   \n")
    await writeFile(join(planDir, "ignored.txt"), "not markdown\n")

    // when
    const candidates = await discoverCodexDistillationCandidates(repo, join(root, "home"))
    const homeCandidates = await discoverCodexDistillationCandidates(repo, repo)

    // then
    expect(candidates).toEqual([
      { path: ".omo/notepads/alpha/decisions.md", kind: "decision", text: "Choose SQLite for WAL durability.\n" },
      { path: ".omo/notepads/alpha/issues.md", kind: "constraint", text: "Do not touch HOME/.omo.\n" },
      { path: ".omo/notepads/alpha/learnings.md", kind: "lesson", text: "Always ref:false timers.\n" },
      { path: ".omo/notepads/alpha/notes.md", kind: "context", text: "General context.\n" },
    ])
    expect(homeCandidates).toEqual([])
  })

  test("#given project notepads and a ledger #when createCodexAtomicDistillation plans and applies #then memories are created and kept on rerun", async () => {
    // given
    const root = await makeTempDir("omo-codex-distill-apply-")
    const repo = join(root, "repo")
    const planDir = join(repo, ".omo", "notepads", "beta")
    await mkdir(planDir, { recursive: true })
    await writeFile(join(planDir, "decisions.md"), "Use deterministic SHA-256 hashes.\n")
    const ledger = memoryLedger()
    const created: Array<{ title: string; kind: string }> = []
    let counter = 0
    const client = {
      async memoryNew(call: { readonly title: string; readonly kind?: string }) {
        counter += 1
        created.push({ title: call.title, kind: call.kind ?? "context" })
        return {
          id: `MEM-${counter}`,
          path: `.vault/memory/MEM-${counter}.md`,
          title: call.title,
          kind: call.kind ?? "context",
        }
      },
      async memoryAttest() {
        return { conforms: true, violations: [] }
      },
      async vaultSync() {
        return { synced: 1, removed: 0, unchanged: 0 }
      },
      async memoryShow() {
        return { id: "MEM-1", path: ".vault/memory/MEM-1.md", title: "x", body: "" }
      },
    }
    const distill = createCodexAtomicDistillation({
      client: client as unknown as Parameters<typeof createCodexAtomicDistillation>[0]["client"],
      cwd: repo,
      repository: repo,
      home: join(root, "home"),
      ledger,
      assignedIntent: "REPO::lead::1",
    })

    // when
    const initialPlan = await distill.plan()
    const initialSummary = summarizeDistillationPlan(initialPlan)
    const compact = compactDistillationSummary(initialPlan)
    const report = await distill.apply()
    const rerunPlan = await distill.plan()

    // then
    expect(codexAtomicDistillInput.safeParse({ operation: "plan" }).success).toBe(true)
    expect(codexAtomicDistillInput.safeParse({ operation: "apply", intent_id: "REPO::lead::1" }).success).toBe(true)
    expect(codexAtomicDistillInput.safeParse({ operation: "delete" }).success).toBe(false)
    expect(initialSummary.create).toBe(1)
    expect(initialSummary.intent_id).toBe("REPO::lead::1")
    expect(compact.hint).toContain("atomic_distill apply")
    expect(report.moves).toHaveLength(1)
    expect(created).toHaveLength(1)
    expect(summarizeDistillationPlan(rerunPlan).keep).toBe(1)
  })

  test("#given an intent submission #when onIntentSubmitted encounters an error #then it warns and returns undefined without throwing", async () => {
    // given
    const warnings: Array<{ message: string; code: string }> = []
    const distill = createCodexAtomicDistillation({
      client: {} as Parameters<typeof createCodexAtomicDistillation>[0]["client"],
      cwd: "/tmp/repo",
      repository: "/tmp/repo",
      ledger: {
        async read() {
          throw new AtomicError("command_failed", { operation: "ledger", sideEffectsPossible: false })
        },
        async write() {
          return undefined
        },
      },
      discover: async () => [],
      warn: (message, code) => warnings.push({ message, code }),
    })

    // when
    const summary = await distill.onIntentSubmitted("REPO::lead::1")

    // then
    expect(summary).toBeUndefined()
    expect(warnings).toEqual([
      { message: "Atomic post-submit_review distillation plan skipped", code: "command_failed" },
    ])
  })
})
