import { test, expect } from "bun:test"
import { mkdtempSync, rmSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AtomicError, createAtomicClient } from "@oh-my-opencode/atomic-core"
import { openJournal } from "./journal"
import { reconcile } from "./reconciler"
const fixture = (name: string) =>
  JSON.parse(readFileSync(join(import.meta.dirname, "../__fixtures__", `lifecycle-${name}.json`), "utf8"))
for (const scenario of ["completed", "ledger", "foreign", "manual", "parked", "abandon"])
  test(`given ${scenario} evidence when recovering a stop then only a proven, owned turn may be mutated`, async () => {
    const root = mkdtempSync(join(tmpdir(), "decision-")),
      managed = !["ledger", "parked", "manual"].includes(scenario),
      life = fixture(scenario === "completed" ? "replayed" : "killed")
    const run = life.lifecycles[0]
    if (scenario === "foreign") run.owner_agent = "other"
    const session = {
      agent: "opencode",
      owner: "omo",
      sessionId: run.owner_session_id,
      repository: root,
      cwd: root,
      checkout: root,
      generation: 1,
      lifecycleRunId: managed ? run.run_id : undefined,
      timeoutMs: 5000,
    } as const
    const output: string[] = []
    const client = createAtomicClient({
      executable: "atomic",
      version: { text: "0.22.1", major: 0, minor: 22, patch: 1 },
      transport: {
        kind: "cli",
        async execute(c) {
          output.push(c.operation)
          if (c.operation === "agent status")
            return JSON.stringify({ agents: [], sessions: [], totals: { sessions: 0, turns: 0, files_touched: 0 } })
          if (c.operation === "agent lifecycle status") return JSON.stringify(life)
          if (c.operation === "session show" && scenario === "ledger")
            return JSON.stringify([{ session_id: session.sessionId, turn_count: 1 }, []])
          if (c.operation === "agent lifecycle abandon") return "{}"
          throw new AtomicError("command_failed", { operation: c.operation, sideEffectsPossible: c.mutation })
        },
      },
    })
    try {
      const j = await openJournal(join(root, "wal"), { nonce: "a", pid: process.pid, startedAt: "now" }, () => {})
      for (const [id, turnId] of [
        ["stop", "a"],
        ["tail", "a"],
        ["next", "b"],
      ])
        await j.transitions.queued({
          session,
          eventId: id,
          admission: "queued",
          event: {
            agent: "opencode",
            verb: id === "stop" ? "stop" : "after-tool",
            payload: { session_id: session.sessionId, turn_number: 1 },
            turnId,
          },
        })
      await j.append({ kind: "in_flight", id: "stop", attempt: ["abandon", "parked"].includes(scenario) ? 3 : 1 })
      await j.append({ kind: "spawned", id: "stop", pid: 2000000000, startIdentity: null })
      if (scenario === "manual") await j.transitions.uncertain("stop", "operation_indeterminate")
      const head = j.state.live.get("stop")
      if (!head) throw new Error("Expected journal head")
      const deps = { client, journal: j, acquire: async () => () => {}, diagnostic: () => {} }
      await reconcile(head, deps)
      switch (scenario) {
        case "manual":
          expect(output).toEqual([])
          expect(head.state).toBe("in_flight")
          break
        case "completed":
        case "ledger":
          expect(j.state.live.has("stop")).toBe(false)
          expect(output).not.toContain("agent hooks opencode stop")
          break
        case "foreign":
          expect(head.state).toBe("parked")
          expect(output).not.toContain("agent lifecycle resume")
          expect(output).not.toContain("agent lifecycle abandon")
          break
        case "abandon":
          expect([...j.state.live.keys()]).toEqual(["next"])
          expect(j.counts().abandoned).toBe(2)
          break
        case "parked":
          expect(head.state).toBe("parked")
          await reconcile(head, deps, true)
          expect(j.counts().abandoned).toBe(1)
          expect(output).not.toContain("agent lifecycle abandon")
          break
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
