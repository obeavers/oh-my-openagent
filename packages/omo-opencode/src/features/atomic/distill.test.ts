import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DistillationLedger, DistillationLedgerEntry } from "@oh-my-opencode/atomic-core"
import {
  createOpenCodeAtomicDistillation,
  discoverOpenCodeDistillationCandidates,
  summarizeDistillationPlan,
} from "./distill"

function memoryLedger(): DistillationLedger {
  let entries: readonly DistillationLedgerEntry[] = []
  return {
    async read() {
      return entries
    },
    async write(next) {
      entries = next
    },
  }
}

describe("OpenCode atomic_distill", () => {
  test("#given project notepads under .omo/notepads #when discovering candidates #then files map to memory kinds and $HOME is skipped", async () => {
    // given
    const repo = await mkdtemp(join(tmpdir(), "omo-oc-distill-"))
    try {
      const planDir = join(repo, ".omo", "notepads", "alpha")
      await mkdir(planDir, { recursive: true })
      await writeFile(join(planDir, "decisions.md"), "Use NAPI by default.\n", "utf8")
      await writeFile(join(planDir, "learnings.md"), "Rebuild Senpi bundles first.\n", "utf8")
      await writeFile(join(planDir, "issues.md"), "Never touch $HOME/.omo.\n", "utf8")
      await writeFile(join(planDir, "notes.md"), "General context.\n", "utf8")
      await writeFile(join(planDir, "empty.md"), "   \n", "utf8")

      // when
      const discovered = await discoverOpenCodeDistillationCandidates(repo, "/different/home")
      const skippedHome = await discoverOpenCodeDistillationCandidates(repo, repo)

      // then
      expect(discovered).toEqual([
        { path: "notepads/alpha/decisions.md", text: "Use NAPI by default.", kind: "decision" },
        { path: "notepads/alpha/issues.md", text: "Never touch $HOME/.omo.", kind: "constraint" },
        { path: "notepads/alpha/learnings.md", text: "Rebuild Senpi bundles first.", kind: "lesson" },
        { path: "notepads/alpha/notes.md", text: "General context.", kind: "context" },
      ])
      expect(skippedHome).toEqual([])
    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })

  test("#given discovered candidates #when plan and apply run #then vault memories are created once and subsequent plans keep them", async () => {
    // given
    const repo = await mkdtemp(join(tmpdir(), "omo-oc-distill-apply-"))
    try {
      const planDir = join(repo, ".omo", "notepads", "wave5")
      await mkdir(planDir, { recursive: true })
      await writeFile(join(planDir, "decisions.md"), "Surface triage summary.\n", "utf8")

      const created: Array<{ kind: string; text: string }> = []
      const attested: string[] = []
      const distillation = createOpenCodeAtomicDistillation({
        cwd: repo,
        repository: repo,
        assignedIntent: () => "WAVE::author::5",
        ledger: memoryLedger(),
        client: {
          async memoryNew(input) {
            created.push({ kind: input.kind, text: input.text })
            return { id: "01m8ftn3zh35e1evsx9qj5jkzm", path: "memory/01m8ftn3zh35e1evsx9qj5jkzm.md" }
          },
          async memoryAttest(input) {
            attested.push(input.id)
            return { conforms: true, violations: [] }
          },
          async vaultSync() {
            return { synced: true, files_scanned: 0, records_indexed: 0, errors: [] } as unknown as Awaited<
              ReturnType<Parameters<typeof createOpenCodeAtomicDistillation>[0]["client"]["vaultSync"]>
            >
          },
          async memoryShow() {
            return { id: "01m8ftn3zh35e1evsx9qj5jkzm" } as unknown as Awaited<
              ReturnType<Parameters<typeof createOpenCodeAtomicDistillation>[0]["client"]["memoryShow"]>
            >
          },
        },
      })

      // when
      const firstPlan = summarizeDistillationPlan(await distillation.plan("ses_1"))
      const report = await distillation.apply("ses_1")
      const secondPlan = summarizeDistillationPlan(await distillation.plan("ses_1"))

      // then
      expect(firstPlan).toMatchObject({ intent_id: "WAVE::author::5", create: 1, keep: 0 })
      expect(report.moves).toHaveLength(1)
      expect(created).toEqual([{ kind: "decision", text: "Surface triage summary." }])
      expect(attested).toEqual(["01m8ftn3zh35e1evsx9qj5jkzm"])
      expect(secondPlan).toMatchObject({ create: 0, keep: 1 })
    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })
})
