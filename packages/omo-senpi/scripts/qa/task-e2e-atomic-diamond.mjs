import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const ids = ["A", "B", "C", "D"]
const parents = { A: [], B: ["A"], C: ["A"], D: ["B", "C"] }
const call = (name, args) => ({ type: "tool_call", name, arguments: args })
const records = (dir) =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((p) => p.endsWith(".json"))
        .map((p) => JSON.parse(readFileSync(join(dir, p), "utf8")))
    : []
export function runDiamond({ scenario, atomic, enabled, drive }) {
  const cwd = scenario.sandbox.cwd
  const nodes = ids.map((id) => ({
    id,
    category: "mockcat",
    prompt: "Execute fixture node " + id,
    dependsOn: parents[id],
  }))
  const definition = { key: "diamond", name: "Diamond", nodes }
  const code =
    "const started=await tool.workflow(" +
    JSON.stringify({ action: "start", definition }) +
    '); if (!started.details?.run_id) throw Error(JSON.stringify(started)); const result=await tool.workflow({action:"wait",detach:false,run_id:started.details.run_id}); print(result.details?.result?.status)'
  const script = {
    parentSteps: [
      call("eval", {
        language: "js",
        on_timeout: "error",
        timeout: 240,
        code,
        summary: "Execute and await the diamond DAG",
      }),
      { type: "text", text: "Diamond finished." },
    ],
    childSteps: [],
    childStepsByPrompt: Object.fromEntries(
      nodes.map(({ id, prompt }) => [
        prompt,
        [
          ...(id === "D" ? ids.slice(0, 3).map((p) => call("read", { path: p + ".txt" })) : []),
          call("write", { path: id + ".txt", content: "written by " + id + "\n" }),
          { type: "text", text: "Node finished." },
        ],
      ]),
    ),
  }
  for (const id of ids) writeFileSync(join(cwd, id + ".txt"), "initial\n")
  writeFileSync(join(cwd, "mock-script.json"), JSON.stringify(script))
  atomic("add", ...ids.map((id) => id + ".txt"), ".vault/intents", "mock-script.json")
  atomic("record", "-m", "Seed diamond fixture")
  const { run, events } = drive()
  const [snapshot] = records(join(scenario.stateDir, "dag", "runs"))
  const tasks = records(join(scenario.stateDir, "tasks"))
  const runHashes = snapshot?.atomic_run_view
    ? JSON.parse(atomic("log", "--view", snapshot.atomic_run_view, "--all", "--format", "json")).map((e) => e.hash)
    : []
  const results = ids.map((id) => {
    const task = tasks.find((r) => r.name === id),
      descriptor = task?.workspace?.descriptor
    const node = snapshot?.nodes.find((n) => n.id === id),
      receipt = node?.atomic_receipt
    const hashes = receipt?.lifecycle.change_hashes ?? []
    const paths = hashes.flatMap((h) => [
      ...new Set(JSON.parse(atomic("change", "--format", "json", h)).hunks.map((v) => v.path)),
    ])
    const transcriptDir = task && join(scenario.stateDir, "children", task.task_id, "sessions", task.task_id)
    const reads =
      id !== "D" || !transcriptDir || !existsSync(transcriptDir)
        ? []
        : readdirSync(transcriptDir)
            .filter((p) => p.endsWith(".jsonl"))
            .flatMap((p) =>
              readFileSync(join(transcriptDir, p), "utf8")
                .trim()
                .split("\n")
                .map((l) => JSON.parse(l))
                .filter((r) => r.message?.role === "toolResult" && r.message.toolName === "read" && !r.message.isError)
                .map((r) => r.message.content[0]?.text),
            )
    const checkout = descriptor?.sandbox_dir ?? cwd
    const files = Object.fromEntries(
      ids.map((p) => [
        p,
        existsSync(join(checkout, p + ".txt")) ? readFileSync(join(checkout, p + ".txt"), "utf8") : null,
      ]),
    )
    return {
      id,
      status: node?.state,
      error: node?.error,
      taskError: task?.error_message,
      view: descriptor?.view,
      checkout,
      reads,
      session: task?.child_session_id,
      receipt,
      paths,
      files,
      matches: enabled
        ? descriptor?.phase === "integrated" &&
          !!receipt &&
          receipt.workspace_id === descriptor.workspace_id &&
          hashes.length === 1 &&
          runHashes.includes(hashes[0]) &&
          paths.length === 1 &&
          paths[0] === id + ".txt" &&
          receipt.lifecycle.sessions.length === 1 &&
          receipt.lifecycle.sessions[0].view === descriptor.view &&
          receipt.lifecycle.sessions[0].session_id === task?.child_session_id
        : !descriptor && !receipt,
    }
  })
  return {
    verified:
      run.status === 0 &&
      snapshot?.status === "completed" &&
      results.every((r) => r.status === "completed" && r.matches) &&
      results[3].reads.join("") ===
        ids
          .slice(0, 3)
          .map((id) => "written by " + id + "\n")
          .join("") &&
      events.some(
        (e) =>
          e.type === "tool_execution_end" &&
          e.toolName === "eval" &&
          !e.isError &&
          e.result?.content?.some((c) => c.text === "completed"),
      ) &&
      ids.every((p) => results[3].files[p] === "written by " + p + "\n") &&
      (enabled
        ? snapshot.atomic_promotion === "manual" && new Set(results.map((r) => r.view)).size === 4
        : runHashes.length === 0),
    enabled,
    exit: run.status,
    status: snapshot?.status,
    runView: snapshot?.atomic_run_view,
    promotion: snapshot?.atomic_promotion,
    runHashes,
    results,
    tools: events
      .filter((e) => e.type === "tool_execution_end")
      .map((e) => ({ tool: e.toolName, error: e.isError, text: e.result?.content?.[0]?.text?.slice(-1200) })),
    stderr: run.stderr?.slice(-700),
  }
}
