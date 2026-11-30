import { createHash } from "node:crypto"
import { readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import type { AtomicClient } from "./client"
import type { AtomicCallOptions } from "./client-runner"
import type { AtomicOpRefusal } from "./op-guard"
import type { AtomicOpLedger } from "./op-ledger"

const PREIMAGE_FILES = 64
const PREIMAGE_BYTES = 4 * 1024 * 1024
const ABSENT = "absent"
const BATCH_TOOL = /(?:^|_)lsp_rename$|(?:^|_)ast_grep_(?:rewrite|scan)$/
// A shell `sg` or `ast-grep` invocation that writes: `--update-all`, or `-U` alone or inside a short-flag cluster.
const SHELL_REWRITE = /(?:^|[\s;&|(])(?:sg|ast-grep)\s[^;&|\n]*?\s(?:--update-all|-[A-Za-z]*U[A-Za-z]*)(?=[\s;&|)]|$)/

export type AtomicBatchKind = "lsp_rename" | "ast_grep"

function commandText(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null || !("command" in input)) return undefined
  const { command } = input
  if (typeof command === "string") return command
  return Array.isArray(command) ? command.filter((part) => typeof part === "string").join(" ") : undefined
}

/** A tool call that rewrites many files at once: `lsp_rename`, an applying ast-grep MCP call, or a writing `sg` shell command. */
export function atomicBatchRewriteKind(tool: string, input: unknown): AtomicBatchKind | undefined {
  const name = tool.toLowerCase().replace(/_{2,}/g, "_")
  if (BATCH_TOOL.test(name)) {
    if (name.endsWith("lsp_rename")) return "lsp_rename"
    return typeof input === "object" && input !== null && "apply" in input && input.apply === true
      ? "ast_grep"
      : undefined
  }
  const command = commandText(input)
  return command !== undefined && SHELL_REWRITE.test(command) ? "ast_grep" : undefined
}

type Preimage = { readonly digest: string; readonly bytes?: Buffer }
type Marker = {
  readonly tool: AtomicBatchKind
  readonly head: string | undefined
  readonly root: string
  readonly dirty: ReadonlyMap<string, Preimage>
}
type Touched = { readonly path: string; readonly digest: string; readonly prior?: Preimage; readonly created: boolean }

async function load(root: string, path: string): Promise<Preimage> {
  try {
    const bytes = await readFile(join(root, path))
    return { digest: createHash("sha256").update(bytes).digest("hex"), bytes }
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "EISDIR")) {
      return { digest: ABSENT }
    }
    throw error
  }
}

type TransactionOptions = {
  readonly client: Pick<AtomicClient, "opLog" | "status" | "restorePaths">
  readonly ledger: AtomicOpLedger
}

/**
 * Brackets one batch rewrite. The marker taken before the tool runs is the journal head plus the bytes of every
 * already-dirty path, so a revert returns the tree to that instant without touching edits the batch did not make.
 */
export function createAtomicBatchTransactions({ client, ledger }: TransactionOptions) {
  const open = new Map<string, Marker>()
  // Applied, unrecorded batches keyed by call id in settle order; undo reverts the latest one first.
  const pending = new Map<string, { readonly marker: Marker; readonly touched: readonly Touched[] }>()

  async function touchedSince(call: AtomicCallOptions, marker: Marker): Promise<Touched[]> {
    const status = await client.status(call)
    const touched: Touched[] = []
    for (const entry of status.entries) {
      const prior = marker.dirty.get(entry.path)
      const { digest } = await load(marker.root, entry.path)
      if (prior === undefined) touched.push({ path: entry.path, digest, created: entry.status === "untracked" })
      else if (prior.digest !== digest) touched.push({ path: entry.path, digest, prior, created: false })
    }
    const listed = new Set(status.entries.map((entry) => entry.path))
    for (const [path, prior] of marker.dirty) {
      if (listed.has(path)) continue
      const { digest } = await load(marker.root, path)
      if (digest !== prior.digest) touched.push({ path, digest, prior, created: false })
    }
    return touched
  }

  async function revert(call: AtomicCallOptions, marker: Marker, touched: readonly Touched[]) {
    const recorded = touched.filter((item) => item.prior === undefined && !item.created).map((item) => item.path)
    const leftover = touched.filter((item) => item.created).map((item) => item.path)
    if (recorded.length > 0) {
      await client.restorePaths({ ...call, paths: recorded })
      const [head] = (await client.opLog({ ...call, limit: 1 })).entries
      if (head?.kind === "materialize") await ledger.append([head.id])
    }
    const rewritten: string[] = []
    for (const { path, prior } of touched) {
      if (prior === undefined) continue
      if (prior.digest === ABSENT) await rm(join(marker.root, path), { force: true })
      else if (prior.bytes !== undefined) await writeFile(join(marker.root, path), prior.bytes)
      else {
        leftover.push(path)
        continue
      }
      rewritten.push(path)
    }
    return { restored: [...recorded, ...rewritten], leftover }
  }

  return {
    async begin(call: AtomicCallOptions, id: string, tool: AtomicBatchKind): Promise<void> {
      const log = await client.opLog({ ...call, limit: 1 })
      const status = await client.status(call)
      const dirty = new Map<string, Preimage>()
      let budget = PREIMAGE_BYTES
      for (const [index, entry] of status.entries.entries()) {
        const { digest, bytes } = await load(status.repository_root, entry.path)
        const kept = index < PREIMAGE_FILES && bytes !== undefined && bytes.length <= budget
        if (kept) budget -= bytes.length
        dirty.set(entry.path, kept ? { digest, bytes } : { digest })
      }
      open.set(id, { tool, head: log.head_state.head, root: status.repository_root, dirty })
    },

    async settle(call: AtomicCallOptions, id: string, outcome: "applied" | "failed") {
      const marker = open.get(id)
      if (marker === undefined) return undefined
      open.delete(id)
      const touched = await touchedSince(call, marker)
      if (outcome === "applied") {
        pending.set(id, { marker, touched })
        return { kind: "applied" as const, tool: marker.tool, paths: touched.map((item) => item.path) }
      }
      return { kind: "restored" as const, tool: marker.tool, ...(await revert(call, marker, touched)) }
    },

    async undoPending(call: AtomicCallOptions) {
      if (pending.size === 0) return undefined
      const { head_state } = await client.opLog({ ...call, limit: 1 })
      for (const [id, entry] of pending) if (entry.marker.head !== head_state.head) pending.delete(id)
      const latest = [...pending].at(-1)
      if (latest === undefined) return undefined
      const [id, { marker, touched }] = latest
      const modified: string[] = []
      for (const item of touched) {
        if ((await load(marker.root, item.path)).digest !== item.digest) modified.push(item.path)
      }
      if (modified.length > 0) {
        const refusal: AtomicOpRefusal = {
          kind: "refused",
          reason: "batch_modified",
          message: "Files of the unrecorded batch changed after it ran; revert them by hand or record first.",
          paths: modified,
        }
        return refusal
      }
      pending.delete(id)
      const reverted = await revert(call, marker, touched)
      return { kind: "undone" as const, source: "pending_batch" as const, tool: marker.tool, ...reverted }
    },
  }
}
