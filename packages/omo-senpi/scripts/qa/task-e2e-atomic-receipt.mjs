import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export function runAtomicReceipt({ scenario, senpiBin, driveSenpi, env, pids }) {
  const { sandbox, stateDir } = scenario
  const atomic = (...args) => execFileSync("atomic", args, { cwd: sandbox.cwd, env, encoding: "utf8" })
  const config = join(sandbox.homeDir, ".omo")
  mkdirSync(config, { recursive: true })
  writeFileSync(
    join(config, "omo.json"),
    JSON.stringify({
      atomic: {
        enabled: true,
        recording: { owner: "omo" },
        isolation: { enabled: true, tasks: true, promotion: "manual" },
      },
    }),
  )
  atomic("identity", "new", "Receipt Tester", "--email", "qa@example.invalid", "--set-default")
  atomic("init", "--vault")
  atomic("intent", "new", "Task receipt")
  const [intent] = JSON.parse(atomic("intent", "list", "--json"))
  atomic("intent", "update", intent.id, "--status", "in_progress")
  const extensions = join(sandbox.agentDir, "extensions")
  mkdirSync(extensions, { recursive: true })
  writeFileSync(
    join(extensions, "receipt-lead.js"),
    `export default pi=>pi.on("session_start",()=>pi.appendEntry("omo-atomic:intent",${JSON.stringify(intent.id)}))`,
  )
  const file = "receipt-proof.txt"
  writeFileSync(join(sandbox.cwd, file), "initial\n")
  const call = (name, args) => ({ type: "tool_call", name, arguments: args })
  writeFileSync(
    join(sandbox.cwd, "mock-script.json"),
    JSON.stringify({
      parentSteps: [
        call("task", {
          category: "mockcat",
          prompt: "Write a receipt fixture",
          name: "receipt-child",
          isolated: true,
          run_in_background: false,
        }),
        { type: "text", text: "Receipt flow finished" },
      ],
      childSteps: [
        call("write", { path: file, content: "verified child\n" }),
        { type: "text", text: "Child wrote receipt fixture" },
      ],
    }),
  )
  atomic("add", file, ".vault/intents", ".omo/omo.json", "mock-script.json")
  atomic("record", "-m", "Seed receipt fixture")
  const { run, events } = driveSenpi(senpiBin, scenario, "Run the isolated task for the lead intent", pids)
  const tasks = join(stateDir, "tasks")
  const records = existsSync(tasks)
    ? readdirSync(tasks)
        .filter((p) => p.endsWith(".json"))
        .map((p) => JSON.parse(readFileSync(join(tasks, p), "utf8")))
    : []
  const record = records.find((record) => record.name === "receipt-child")
  const workspace = record?.workspace?.descriptor,
    receipt = workspace?.lifecycle_receipt
  const changed =
    receipt?.change_hashes.flatMap((hash) =>
      JSON.parse(atomic("change", "--format", "json", hash)).hunks.map((h) => h.path),
    ) ?? []
  return {
    verified:
      run.status === 0 &&
      record?.status === "completed" &&
      workspace?.work_item === intent.id &&
      receipt?.sessions.some((s) => s.session_id === record.child_session_id) &&
      receipt.views.includes(workspace.view) &&
      changed.includes(file),
    exit: run.status,
    status: record?.status,
    error: record?.error_message,
    receipt,
    changed: [...new Set(changed)],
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
