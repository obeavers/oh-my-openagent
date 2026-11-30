import { existsSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { join, parse, resolve } from "node:path"
import {
  AtomicError,
  atomicEditPaths,
  loadAtomicWhyCard,
  withinAtomicWhyBudget,
} from "../../../../../atomic-core/src/index"
import type { ResolvedOmoAtomicPolicy } from "../../../../../omo-config-core/src/index"
import type { CodexBackendInvocation } from "./runtime-probe"
import { digest, errorCode, sessionRoot } from "./runtime-state"

async function claim(path: string): Promise<boolean> {
  try {
    await writeFile(path, "", { flag: "wx", mode: 0o600 })
    return true
  } catch (error) {
    if (errorCode(error, "EEXIST")) return false
    throw error
  }
}

export async function runCodexWhyInjector(
  hook: {
    readonly session_id: string
    readonly cwd: string
    readonly tool_name?: string
    readonly tool_input?: unknown
  },
  policy: ResolvedOmoAtomicPolicy,
  backend: CodexBackendInvocation,
): Promise<string> {
  if (!policy.authorized || !hook.tool_name) return ""
  const edit = { cwd: hook.cwd, tool: hook.tool_name, input: hook.tool_input }
  // Pre-filter before the backend: any edit path counts; the repository scope applies once the probe names the root.
  if (atomicEditPaths({ ...edit, repository: parse(resolve(hook.cwd)).root }).length === 0) return ""
  const markerRoot = join(sessionRoot(hook.session_id), "why")
  const { settings } = policy
  let diagnostic: string | undefined
  const output = await withinAtomicWhyBudget(
    settings.why_timeout_ms,
    async (signal) => {
      const { probe } = await backend.get(hook.cwd, policy, signal)
      if (probe.kind === "unavailable") throw probe.error
      if (probe.kind !== "ready") return ""
      const paths = atomicEditPaths({ ...edit, repository: probe.repositoryRoot })
      await mkdir(markerRoot, { recursive: true, mode: 0o700 })
      const cards: string[] = []
      let serialized = ""
      for (const path of paths) {
        if (signal.aborted || Buffer.byteLength(serialized, "utf8") >= 2048) break
        const marker = join(markerRoot, digest(JSON.stringify([probe.repositoryRoot, path])))
        if (existsSync(marker)) continue
        const card = await loadAtomicWhyCard(probe.client, {
          cwd: hook.cwd,
          path,
          signal,
          vaultBudget: settings.context.enabled ? Math.min(1500, settings.context.budget_chars) : 0,
        }).catch((error: unknown) => {
          if (error instanceof AtomicError && error.code === "command_failed" && !signal.aborted) return undefined
          throw error
        })
        if (card === undefined) continue
        const candidate = `${JSON.stringify({
          hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: [...cards, card].join("\n\n") },
        })}\n`
        if (Buffer.byteLength(candidate, "utf8") > 4096) break
        if (!(await claim(marker))) continue
        cards.push(card)
        serialized = candidate
      }
      return serialized
    },
    (code) => {
      diagnostic = code
    },
  )
  if (diagnostic !== undefined) {
    try {
      await mkdir(markerRoot, { recursive: true, mode: 0o700 })
      if (await claim(join(markerRoot, "warned")))
        process.stderr.write(`[atomic] Why reference skipped: ${diagnostic}\n`)
    } catch (error) {
      if (!(error instanceof Error)) throw error
    }
  }
  return output ?? ""
}
