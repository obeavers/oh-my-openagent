import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { connect } from "node:net"
import { join } from "node:path"
const repo = process.cwd(),
  cfg = JSON.parse(readFileSync(join(repo, "case.json"), "utf8")),
  args = process.argv.slice(2),
  op = args.slice(0, 3).join(" "),
  name = args[0],
  started = join(repo, "started"),
  landed = join(repo, "landed")
const log = join(repo, "invocations.ndjson")
appendFileSync(log, JSON.stringify({ args, pid: process.pid }) + "\n")
const reply = (x) => process.stdout.write(JSON.stringify(x))
if (name === "--version") console.log("atomic 0.22.1")
else if (name === "status")
  reply({
    repository_root: repo,
    schema_version: 1,
    state: "merkle",
    view: "main",
    clean: true,
    needs_reindex: false,
    stale_index_count: 0,
    entries: [],
  })
else if (name === "view" && args[1] === "list")
  reply({
    schema_version: 1,
    source: "local",
    repository_root: repo,
    remote: null,
    current_view: "main",
    views: [
      {
        name: "main",
        current: true,
        scope: "shared",
        parent: null,
        change_count: 1,
        own_change_count: 1,
        inherited_change_count: 0,
        state: "merkle",
        set_id: null,
      },
    ],
  })
else if (name === "identity") console.log("Current identity: fixture")
else if (name === "vault")
  process.stdout.write(
    readFileSync(
      new URL(
        `../../../atomic-core/src/__fixtures__/0.22.1/${args.includes("--candidates-only") ? "vault-candidates-json.txt" : "vault-context-json.txt"}`,
        import.meta.url,
      ),
    ),
  )
else if (name === "session") {
  if (!existsSync(landed)) process.exitCode = 128
  else reply([{ session_id: cfg.sessionId, turn_count: 1 }, []])
} else if (op === "agent status --json") {
  const ok = existsSync(landed) && (cfg.row === "A" || cfg.row === "F")
  reply({
    agents: [],
    sessions: [],
    totals: { sessions: 0, turns: 0, files_touched: 0 },
    hook_sessions: ok
      ? [
          {
            agent: "opencode",
            session_id: cfg.sessionId,
            health: { verbs: { stop: { outcome: "ok", last_ok: new Date().toISOString() } } },
          },
        ]
      : [],
  })
} else if (op === "agent lifecycle status") {
  reply(
    JSON.parse(
      readFileSync(new URL(`./lifecycle-${existsSync(landed) ? "replayed" : "killed"}.json`, import.meta.url), "utf8"),
    ),
  )
} else if (args[1] === "repair" || args[1] === "lifecycle") {
  reply({})
} else if (args[1] === "hooks") {
  const verb = args[3]
  if (verb === cfg.verb && !existsSync(started) && cfg.row !== "H") {
    writeFileSync(started, String(process.pid))
    const socket = connect(cfg.port, "127.0.0.1")
    await new Promise((resolve, reject) => {
      socket.once("error", reject)
      socket.once("data", resolve)
    })
    socket.destroy()
  }
  if (verb === cfg.verb) {
    if (cfg.row === "E") process.exitCode = 1
    else writeFileSync(landed, "1")
  }
} else process.exitCode = 2
