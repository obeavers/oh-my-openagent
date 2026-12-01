import { describe, expect, test } from "bun:test"
import type { DistillationLedgerEntry } from "@oh-my-opencode/atomic-core"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import type { ComponentContext } from "../../extension/types"
import { createAtomicDistillation, registerAtomicDistillation } from "./distill"

const CWD = "/repo"
const sessionCtx = (id: string, cwd = CWD) => ({
  cwd,
  agentDir: "/agent",
  sessionManager: { getSessionId: () => id, getEntries: () => [], getBranch: () => [] },
})

function harness(notes: readonly { path: string; text: string }[]) {
  const pi = new FakeExtensionAPI()
  const logs: unknown[] = []
  const ctx = {
    logger: { info: (...args: unknown[]) => logs.push(args), warn: () => {}, error: () => {}, debug: () => {} },
    config: { getFlag: () => false },
    atomicProjectMemory: async () => notes,
  } as unknown as ComponentContext
  const written: string[] = []
  let entries: readonly DistillationLedgerEntry[] = []
  const client = {
    memoryNew: async ({ text }: { text: string }) => {
      written.push(text)
      return { file: "x", id: `01m8kepr8scmh59aetkdb4qsc${written.length}`, kind: "context" }
    },
    memoryAttest: async () => ({ conforms: true, violations: [] }),
    vaultSync: async () => {},
    memoryShow: async ({ id }: { id: string }) => ({
      "@id": id,
      "@type": "Memory" as const,
      memoryKind: "context",
      status: "active",
      text: "",
    }),
  }
  const distillation = createAtomicDistillation(ctx, {
    client,
    cwd: CWD,
    repository: CWD,
    env: {},
    assignedIntent: () => "PIMO-9",
    ledger: {
      read: async () => entries,
      write: async (next) => {
        entries = next
      },
    },
  })
  registerAtomicDistillation(pi, ctx, distillation, CWD)
  const command = pi.commands.find((entry) => entry.name === "atomic-distill")?.options["handler"] as (
    args: string,
  ) => Promise<string>
  const tool = pi.tools.find((entry) => entry["name"] === "atomic_distill")?.["execute"] as (
    id: string,
    args: unknown,
    signal: undefined,
    update: undefined,
    eventCtx: unknown,
  ) => Promise<{ details: unknown; isError?: boolean }>
  return { pi, ctx, command, tool, written, ledger: () => entries, logs, distillation }
}

describe("atomic distillation surface", () => {
  test("#given project and personal notes #when the user applies distillation #then only the project note moves and the move is recorded", async () => {
    const { pi, ctx, command, written, ledger } = harness([
      { path: "notes/build.md", text: "bun 1.4.5 is the pinned toolchain" },
      { path: "people/oliver.md", text: "prefers terse replies" },
      { path: "system/human.md", text: "works from Lisbon" },
    ])
    await pi.dispatch("session_start", { type: "session_start" }, sessionCtx("s1"))

    const output = JSON.parse(await command("apply"))

    expect(written).toEqual(["bun 1.4.5 is the pinned toolchain"])
    expect(output.moves).toEqual([
      { path: "notes/build.md", memory_id: "01m8kepr8scmh59aetkdb4qsc1", status: "active" },
    ])
    expect(output.skipped_private).toEqual(["people/oliver.md", "system/human.md"])
    expect(ledger().map(({ path, status, intent_id }) => [path, status, intent_id])).toEqual([
      ["notes/build.md", "active", "PIMO-9"],
    ])
    expect([...((await ctx.atomicDistilledPaths?.()) ?? [])]).toEqual(["notes/build.md"])
  })

  test("#given a bound session #when the tool plans without applying #then the plan is summarized and the vault is untouched", async () => {
    const { tool, written } = harness([
      { path: "notes/build.md", text: "fact" },
      { path: "people/x.md", text: "p" },
    ])

    const result = await tool("call", { operation: "plan" }, undefined, undefined, sessionCtx("s2"))

    expect(result.isError).toBeUndefined()
    expect(result.details).toMatchObject({
      intent_id: "PIMO-9",
      create: 1,
      skip_private: 1,
      keep: 0,
      supersede: 0,
      retract: 0,
    })
    expect(written).toEqual([])
  })

  test("#given a session in another checkout #when the tool runs #then it refuses without touching the vault", async () => {
    const { tool, written } = harness([{ path: "notes/build.md", text: "fact" }])

    const result = await tool("call", { operation: "apply" }, undefined, undefined, sessionCtx("s3", "/elsewhere"))

    expect(result.isError).toBe(true)
    expect(written).toEqual([])
  })

  test("#given a submitted intent #when post-intent distillation runs #then the move is logged under that intent", async () => {
    const { distillation, ledger, logs } = harness([{ path: "notes/build.md", text: "fact" }])

    await distillation.onIntentSubmitted("PIMO-12", "s4")

    expect(ledger().map(({ intent_id }) => intent_id)).toEqual(["PIMO-12"])
    expect(logs).toHaveLength(1)
  })

  test("#given two active sessions in one host #when the newer session shuts down #then /atomic-distill falls back to the surviving session", async () => {
    // given
    const seenSessions: string[] = []
    const pi = new FakeExtensionAPI()
    const ctx = {
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      config: { getFlag: () => false },
      atomicProjectMemory: async (sessionId: string) => {
        seenSessions.push(sessionId)
        return [{ path: "notes/build.md", text: `fact-${sessionId}` }]
      },
    } as unknown as ComponentContext
    const distillation = createAtomicDistillation(ctx, {
      client: {
        memoryNew: async () => ({ file: "x", id: "01m8kepr8scmh59aetkdb4qsc1", kind: "context" }),
        memoryAttest: async () => ({ conforms: true, violations: [] }),
        vaultSync: async () => {},
        memoryShow: async ({ id }) => ({
          "@id": id,
          "@type": "Memory" as const,
          memoryKind: "context",
          status: "active",
          text: "",
        }),
      },
      cwd: CWD,
      repository: CWD,
      env: {},
      assignedIntent: (sessionId) => `INTENT-${sessionId}`,
      ledger: { read: async () => [], write: async () => {} },
    })
    registerAtomicDistillation(pi, ctx, distillation, CWD)
    const command = pi.commands.find((entry) => entry.name === "atomic-distill")?.options["handler"] as (
      args: string,
    ) => Promise<string>

    // when
    await pi.dispatch("session_start", { type: "session_start" }, sessionCtx("s-a"))
    await pi.dispatch("session_start", { type: "session_start" }, sessionCtx("s-b"))
    await pi.dispatch("session_shutdown", { type: "session_shutdown", reason: "quit", closed: true }, sessionCtx("s-b"))
    const survivingOutput = JSON.parse(await command("plan"))
    await pi.dispatch("session_shutdown", { type: "session_shutdown", reason: "quit", closed: true }, sessionCtx("s-a"))
    const afterAllClosed = await command("plan")

    // then
    expect(seenSessions).toEqual(["s-a"])
    expect(survivingOutput.intent_id).toBe("INTENT-s-a")
    expect(afterAllClosed).toBe("No Atomic-bound session in this directory.")
  })

  test("#given two active sessions in one host #when /atomic-distill receives commandCtx #then it targets the invoking session and clears on quit", async () => {
    // given
    const seenSessions: string[] = []
    const pi = new FakeExtensionAPI()
    const ctx = {
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      config: { getFlag: () => false },
      atomicProjectMemory: async (sessionId: string) => {
        seenSessions.push(sessionId)
        return [{ path: "notes/build.md", text: `fact-${sessionId}` }]
      },
    } as unknown as ComponentContext
    const distillation = createAtomicDistillation(ctx, {
      client: {
        memoryNew: async () => ({ file: "x", id: "01m8kepr8scmh59aetkdb4qsc1", kind: "context" }),
        memoryAttest: async () => ({ conforms: true, violations: [] }),
        vaultSync: async () => {},
        memoryShow: async ({ id }) => ({
          "@id": id,
          "@type": "Memory" as const,
          memoryKind: "context",
          status: "active",
          text: "",
        }),
      },
      cwd: CWD,
      repository: CWD,
      env: {},
      assignedIntent: (sessionId) => `INTENT-${sessionId}`,
      ledger: { read: async () => [], write: async () => {} },
    })
    registerAtomicDistillation(pi, ctx, distillation, CWD)
    const command = pi.commands.find((entry) => entry.name === "atomic-distill")?.options["handler"] as (
      args: string,
      commandCtx?: unknown,
    ) => Promise<string>

    // when
    await pi.dispatch("session_start", { type: "session_start" }, sessionCtx("s-a"))
    await pi.dispatch("session_start", { type: "session_start" }, sessionCtx("s-b"))
    const targeted = JSON.parse(await command("plan", sessionCtx("s-a")))
    const foreignCwd = await command("plan", sessionCtx("s-other", "/elsewhere"))
    await pi.dispatch("session_shutdown", { type: "session_shutdown", reason: "quit" }, sessionCtx("s-a"))
    const afterQuit = await command("plan")

    // then
    expect(seenSessions).toEqual(["s-a"])
    expect(targeted.intent_id).toBe("INTENT-s-a")
    expect(foreignCwd).toBe("No Atomic-bound session in this directory.")
    expect(afterQuit).toBe("No Atomic-bound session in this directory.")
  })

  test("#given interactive UI context #when /atomic-distill runs #then it emits visible notifications and displays the output message", async () => {
    // given
    const { pi, command } = harness([{ path: "notes/build.md", text: "fact" }])
    const notifications: Array<{ message: string; level: string }> = []
    const uiCtx = (id: string, cwd = CWD) => ({
      ...sessionCtx(id, cwd),
      ui: {
        notify: (message: string, level: string) => {
          notifications.push({ message, level })
        },
      },
    })
    const commandWithCtx = command as unknown as (args: string, commandCtx?: unknown) => Promise<string>

    // when: unbound session then bound session
    const unbound = await commandWithCtx("plan", uiCtx("s-unbound", "/elsewhere"))
    await pi.dispatch("session_start", { type: "session_start" }, sessionCtx("s-ui"))
    const output = await commandWithCtx("plan", uiCtx("s-ui"))

    // then
    expect(unbound).toBe("No Atomic-bound session in this directory.")
    expect(notifications).toEqual([
      { message: "No Atomic-bound session in this directory.", level: "warning" },
      { message: "Atomic distillation plan completed.", level: "info" },
    ])
    expect(pi.messages).toEqual([
      {
        message: { customType: "omo-atomic:distill", content: output, display: true },
        options: { triggerTurn: false },
      },
    ])
  })
})
