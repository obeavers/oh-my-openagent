import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { runDiamond } from "./task-e2e-atomic-diamond.mjs"

export function runAtomicReceipt({ scenario, senpiBin, driveSenpi, env, pids }) {
  const { sandbox, stateDir } = scenario
  const enabled = process.env.TASK_E2E_ATOMIC_DISABLED !== "1"
  const atomic = (...args) => execFileSync("atomic", args, { cwd: sandbox.cwd, env, encoding: "utf8" })
  const config = join(sandbox.homeDir, ".omo")
  const projectConfig = join(sandbox.cwd, ".omo", "omo.json")
  const routing = JSON.parse(readFileSync(projectConfig, "utf8"))
  unlinkSync(projectConfig)
  mkdirSync(config, { recursive: true })
  writeFileSync(
    join(config, "omo.json"),
    JSON.stringify({
      ...routing,
      ...(process.env.TASK_E2E_ATOMIC_PROCESS === "1"
        ? { task: { default_execution_mode: "process", process_runner: "child-process" } }
        : {}),
      atomic: {
        enabled,
        recording: { owner: "omo" },
        isolation: { enabled: true, tasks: true, promotion: "manual", sandbox_root: join(sandbox.root, "workspaces") },
      },
      agents: { explore: { model: "omo-mock/mock-1" } },
    }),
  )
  atomic("identity", "new", "Receipt Tester", "--email", "qa@example.invalid", "--set-default")
  atomic("init", "--vault")
  if (process.env.TASK_E2E_ATOMIC_NO_INTENT === "1")
    return runNoIntent({ scenario, atomic, drive: driveSenpi, senpiBin, pids })
  atomic("intent", "new", "Task receipt")
  const [intent] = JSON.parse(atomic("intent", "list", "--json"))
  atomic("intent", "update", intent.id, "--status", "in_progress")
  const extensions = join(sandbox.agentDir, "extensions")
  mkdirSync(extensions, { recursive: true })
  writeFileSync(
    join(extensions, "receipt-lead.js"),
    `export default pi=>pi.on("session_start",()=>pi.appendEntry("omo-atomic:intent",${JSON.stringify(intent.id)}))`,
  )
  if (process.env.TASK_E2E_ATOMIC_DIAMOND === "1")
    return runDiamond({
      scenario,
      atomic,
      enabled,
      drive: () => driveSenpi(senpiBin, scenario, "Execute the diamond workflow", pids),
    })
  const writers = Array.from({ length: 4 }, (_, index) => `receipt-worker-${index}`)
  const call = (name, args) => ({ type: "tool_call", name, arguments: args })
  const files = ["lead.txt", ...writers.map((name) => `${name}.txt`)]
  for (const file of files) writeFileSync(join(sandbox.cwd, file), "initial\n")
  writeFileSync(
    join(sandbox.cwd, "mock-script.json"),
    JSON.stringify({
      parentSteps: [
        call("write", { path: "lead.txt", content: "parent edit\n" }),
        call("task", {
          run_in_background: false,
          tasks: writers.map((name) => ({ category: "mockcat", prompt: `Write ${name}`, name })),
        }),
        call("task", {
          subagent_type: "explore",
          prompt: "Read without writing",
          name: "reader",
          run_in_background: false,
        }),
        { type: "text", text: "Receipt flow finished" },
      ],
      childSteps: [{ type: "text", text: "Read only." }],
      childStepsByPrompt: Object.fromEntries(
        writers.map((name) => [
          `Write ${name}`,
          [
            { ...call("write", { path: `${name}.txt`, content: `${name}\n` }), delayMs: 12000 },
            { type: "text", text: "Finished writing." },
          ],
        ]),
      ),
    }),
  )
  atomic("add", ...files, ".vault/intents", "mock-script.json")
  atomic("record", "-m", "Seed receipt fixture")
  const { run, events } = driveSenpi(senpiBin, scenario, "Run the isolated task for the lead intent", pids)
  const tasks = join(stateDir, "tasks")
  const records = existsSync(tasks)
    ? readdirSync(tasks)
        .filter((p) => p.endsWith(".json"))
        .map((p) => JSON.parse(readFileSync(join(tasks, p), "utf8")))
    : []
  if (!enabled) {
    const status = JSON.parse(atomic("agent", "status", "--json"))
    const shared = writers.every((name) => readFileSync(join(sandbox.cwd, `${name}.txt`), "utf8") === `${name}\n`)
    return {
      verified:
        run.status === 0 &&
        records.length === 5 &&
        shared &&
        records.every((r) => !r.workspace && r.status === "completed") &&
        !(status.hook_sessions ?? []).length,
      enabled,
      shared,
      tasks: records.length,
      sessions: status.hook_sessions ?? [],
    }
  }
  const paths = (hash) => [...new Set(JSON.parse(atomic("change", "--format", "json", hash)).hunks.map((h) => h.path))]
  const changes = writers.map((name) => {
    const record = records.find((record) => record.name === name)
    const workspace = record?.workspace?.descriptor
    const receipt = workspace?.lifecycle_receipt
    const hashes = receipt?.change_hashes ?? []
    const sessionsDir = record && join(stateDir, "children", record.task_id, "sessions", record.task_id)
    const headers =
      sessionsDir && existsSync(sessionsDir)
        ? readdirSync(sessionsDir)
            .filter((f) => f.endsWith(".jsonl"))
            .map((f) => JSON.parse(readFileSync(join(sessionsDir, f), "utf8").split("\n", 1)[0]))
        : []
    const session =
      record?.child_session_id ?? (headers.length === 1 && headers[0].type === "session" ? headers[0].id : undefined)
    return {
      name,
      mode: record?.execution_mode,
      started: record?.started_at,
      terminal: record?.terminal_at,
      status: record?.status,
      error: record?.error_message,
      session,
      view: workspace?.view,
      receipt,
      hashes,
      paths: hashes.flatMap(paths),
      bound:
        !!receipt?.sessions.some((s) => s.session_id === session) &&
        receipt.views.includes(workspace.view) &&
        workspace.work_item === intent.id,
    }
  })
  const reader = records.find((r) => r.name === "reader")
  const parent = records[0]?.parent_session_id
  const sessions = JSON.parse(atomic("agent", "status", "--json")).hook_sessions
  const correlation = sessions.find((s) => s.session_id === reader?.child_session_id)
  const lead = parent && JSON.parse(atomic("session", "show", "--json", parent))
  const leadHashes = lead?.[1]?.flatMap((t) => t.change_hashes) ?? []
  const leadPaths = leadHashes.flatMap(paths)
  const concurrent =
    Math.max(...changes.map((c) => Date.parse(c.started))) < Math.min(...changes.map((c) => Date.parse(c.terminal)))
  return {
    verified:
      run.status === 0 &&
      concurrent &&
      changes.every(
        (r) =>
          r.status === "completed" &&
          r.bound &&
          r.hashes.length === 1 &&
          r.paths.length === 1 &&
          r.paths[0] === `${r.name}.txt`,
      ) &&
      new Set(changes.map((r) => r.view)).size === 4 &&
      leadHashes.length === 1 &&
      leadPaths.length === 1 &&
      leadPaths[0] === "lead.txt" &&
      new Set([...leadHashes, ...changes.flatMap((r) => r.hashes)]).size === 5 &&
      !!reader?.child_session_id &&
      reader.status === "completed" &&
      !reader.workspace &&
      correlation?.parent_session_id === parent,
    exit: run.status,
    parent,
    leadHashes,
    leadPaths,
    changes,
    concurrent,
    reader: {
      session: reader?.child_session_id,
      status: reader?.status,
      parent: correlation?.parent_session_id,
      allocated: !!reader?.workspace,
    },
    tools: events
      .filter((e) => e.type === "tool_execution_end")
      .map((e) => ({
        name: e.toolName,
        error: e.isError,
        reason: e.result?.details?.reason,
        code: e.result?.details?.code,
      })),
  }
}

// P0-4: a plain write-capable task with Atomic on and no active intent runs unisolated instead of failing invalid_input.
function runNoIntent({ scenario, atomic, drive, senpiBin, pids }) {
  const { sandbox, stateDir } = scenario
  const call = (name, args) => ({ type: "tool_call", name, arguments: args })
  writeFileSync(join(sandbox.cwd, "plain.txt"), "initial\n")
  writeFileSync(
    join(sandbox.cwd, "mock-script.json"),
    JSON.stringify({
      parentSteps: [
        call("task", { category: "mockcat", prompt: "Write plain", name: "plain-writer", run_in_background: false }),
        { type: "text", text: "No intent flow finished" },
      ],
      childSteps: [
        call("write", { path: "plain.txt", content: "plain-writer\n" }),
        { type: "text", text: "Finished writing." },
      ],
    }),
  )
  atomic("add", "plain.txt", "mock-script.json")
  atomic("record", "-m", "Seed no-intent fixture")
  const intents = JSON.parse(atomic("intent", "list", "--json"))
  const { run, events } = drive(senpiBin, scenario, "Run a plain task without an intent", pids)
  const tasks = join(stateDir, "tasks")
  const records = existsSync(tasks)
    ? readdirSync(tasks)
        .filter((p) => p.endsWith(".json"))
        .map((p) => JSON.parse(readFileSync(join(tasks, p), "utf8")))
    : []
  const tools = events
    .filter((e) => e.type === "tool_execution_end")
    .map((e) => ({
      name: e.toolName,
      error: e.isError,
      code: e.result?.details?.code,
      text: JSON.stringify(e.result?.content ?? "").slice(0, 400),
    }))
  const invalidInput = tools.some((t) => t.code === "invalid_input" || t.text.includes("atomic_intent new"))
  const record = records.find((r) => r.name === "plain-writer")
  const shared = readFileSync(join(sandbox.cwd, "plain.txt"), "utf8") === "plain-writer\n"
  return {
    verified:
      run.status === 0 &&
      intents.length === 0 &&
      !invalidInput &&
      record?.status === "completed" &&
      !record.workspace &&
      shared,
    mode: "no-intent",
    exit: run.status,
    stderr: (run.stderr ?? "").slice(0, 1500),
    intents: intents.length,
    invalidInput,
    task: record && { status: record.status, error: record.error_message, workspace: !!record.workspace },
    shared,
    tools,
  }
}
