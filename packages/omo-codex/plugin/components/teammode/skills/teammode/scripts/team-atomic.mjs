import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"

const bundle = ["../../../components/atomic/dist/cli.js", "../../../../atomic/dist/cli.js"]
  .map((path) => fileURLToPath(new URL(path, import.meta.url)))
  .find(existsSync)

export async function workspaceCommand(cwd, input, allocated) {
  if (!bundle) throw new Error("Atomic runtime bundle is missing; reinstall the OmO Codex plugin.")
  const child = spawn(process.execPath, [bundle, "workspace", "--input-json", JSON.stringify(input)], {
    cwd,
    stdio: ["pipe", "pipe", "inherit"],
    shell: false,
  })
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject)
    child.once("close", resolve)
  })
  void exited.catch(() => undefined)
  let result
  try {
    if (!allocated) child.stdin.end()
    for await (const line of createInterface({ input: child.stdout })) {
      const reply = JSON.parse(line)
      if (reply.allocation) {
        if (!allocated || result) throw new Error("Unexpected Atomic allocation receipt.")
        await allocated(reply.allocation)
        child.stdin.end("persisted\n")
      } else {
        result = reply
      }
    }
    const code = await exited
    if (code === 0 && result?.ok === true) return result.result
    const failure = result?.error
    throw new Error(
      failure
        ? `${failure.code}: ${failure.message} ${failure.recovery}`
        : `Atomic workspace exited without a receipt (${code}).`,
    )
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin.end()
      await exited
    }
  }
}

export async function workspaceProvider(cwd, requested) {
  if (requested === "git") return "git"
  if (requested === "atomic") return "atomic"
  if (requested !== undefined) throw new Error("--provider must be git or atomic")
  return bundle && (await workspaceCommand(cwd, { operation: "policy" })).enabled ? "atomic" : "git"
}

export function memberWorkspaceRequest(operation, team, member) {
  return { operation, team: team.teamId, member: member.id, descriptor: member.workspace, teamDir: team.paths.dir }
}
