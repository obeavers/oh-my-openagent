import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, posix } from "node:path"

import * as z from "zod"

import type { AtomicClient } from "./client"
import type { AtomicCallOptions } from "./client-runner"
import { ATOMIC_MEMORY_KINDS, type AtomicMemoryKind } from "./contracts"
import { AtomicError } from "./errors"
import { ATOMIC_MEMORY_STATUSES, type AtomicMemoryStatus, transitionAtomicMemoryStatus } from "./memory-lifecycle"

/** A project memory note offered for distillation; the harness supplies only project-scoped stores. */
export type DistillationCandidate = {
  readonly path: string
  readonly text: string
  readonly kind?: AtomicMemoryKind
}

const DistillationLedgerEntrySchema = z.object({
  path: z.string(),
  memory_id: z.string(),
  content_hash: z.string(),
  status: z.enum(ATOMIC_MEMORY_STATUSES),
  moved_at: z.string(),
  intent_id: z.string().optional(),
  superseded_by: z.string().optional(),
})
const DistillationLedgerSchema = z.object({
  schema_version: z.literal(1),
  entries: z.array(DistillationLedgerEntrySchema),
})

export type DistillationLedgerEntry = z.infer<typeof DistillationLedgerEntrySchema>

export type DistillationAction =
  | { readonly kind: "create"; readonly candidate: DistillationCandidate; readonly memoryKind: AtomicMemoryKind }
  | {
      readonly kind: "supersede"
      readonly candidate: DistillationCandidate
      readonly memoryKind: AtomicMemoryKind
      readonly previous: DistillationLedgerEntry
    }
  | { readonly kind: "retract"; readonly previous: DistillationLedgerEntry }
  | { readonly kind: "keep"; readonly previous: DistillationLedgerEntry }
  | { readonly kind: "skip_private"; readonly path: string }

export type DistillationPlan = {
  readonly intentId?: string
  readonly actions: readonly DistillationAction[]
}

export type DistillationMove = {
  readonly path: string
  readonly memory_id: string
  readonly status: AtomicMemoryStatus
  readonly previous_memory_id?: string
}

export type DistillationReport = {
  readonly moves: readonly DistillationMove[]
  readonly skipped_private: readonly string[]
  readonly kept: number
}

/** Personal cross-repo memory never leaves memory-core, whatever store it was found in. */
const PRIVATE_PREFIXES = ["system/", "people/", "reference/self/"] as const

export function isPrivateMemoryPath(path: string): boolean {
  const normalized = posix.normalize(path.replace(/\\/g, "/")).replace(/^\/+/, "")
  // A path that climbs out of the store cannot be classified, so it never leaves memory-core.
  if (normalized === ".." || normalized.startsWith("../")) return true
  return PRIVATE_PREFIXES.some((prefix) => normalized === prefix.slice(0, -1) || normalized.startsWith(prefix))
}

export function distillationContentHash(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

function memoryKindOf(candidate: DistillationCandidate): AtomicMemoryKind {
  return candidate.kind !== undefined && ATOMIC_MEMORY_KINDS.includes(candidate.kind) ? candidate.kind : "context"
}

/**
 * Classifies every project note against the ledger of earlier moves: a new note is created
 * `active`; a changed note supersedes its earlier vault memory; a note that disappeared retracts
 * it; an unchanged note is kept. Nothing is ever deleted, and a private path is only reported.
 */
export function planDistillation(
  candidates: readonly DistillationCandidate[],
  ledger: readonly DistillationLedgerEntry[],
  options: { readonly intentId?: string } = {},
): DistillationPlan {
  const actions: DistillationAction[] = []
  const live = new Map(ledger.filter((entry) => entry.status === "active").map((entry) => [entry.path, entry]))
  const seen = new Set<string>()
  for (const candidate of candidates) {
    if (seen.has(candidate.path)) continue
    seen.add(candidate.path)
    if (isPrivateMemoryPath(candidate.path)) {
      actions.push({ kind: "skip_private", path: candidate.path })
      continue
    }
    const previous = live.get(candidate.path)
    const memoryKind = memoryKindOf(candidate)
    if (previous === undefined) actions.push({ kind: "create", candidate, memoryKind })
    else if (previous.content_hash === distillationContentHash(candidate.text)) actions.push({ kind: "keep", previous })
    else actions.push({ kind: "supersede", candidate, memoryKind, previous })
  }
  for (const [path, previous] of live) {
    if (!seen.has(path)) actions.push({ kind: "retract", previous })
  }
  return { ...(options.intentId === undefined ? {} : { intentId: options.intentId }), actions }
}

export type ApplyDistillationOptions = AtomicCallOptions & {
  readonly client: Pick<AtomicClient, "memoryNew" | "memoryAttest" | "vaultSync" | "memoryShow">
  readonly repository: string
  readonly ledger: DistillationLedger
  readonly now?: () => string
}

function intentUrn(id: string): string {
  return id.startsWith("urn:") ? id : `urn:atomic:intent:${id}`
}

function memoryUrn(id: string): string {
  return id.startsWith("urn:") ? id : `urn:atomic:memory:${id}`
}

/** Writes the plan through the vault and records each move in the ledger before returning. */
export async function applyDistillation(
  plan: DistillationPlan,
  options: ApplyDistillationOptions,
): Promise<DistillationReport> {
  const { client, repository, ledger, now = () => new Date().toISOString(), ...call } = options
  const entries = [...(await ledger.read())]
  const moves: DistillationMove[] = []
  const skipped: string[] = []
  let kept = 0
  const upsert = (entry: DistillationLedgerEntry) => {
    const index = entries.findIndex((item) => item.memory_id === entry.memory_id)
    if (index === -1) entries.push(entry)
    else entries[index] = entry
  }
  const derivedFrom = (previous?: DistillationLedgerEntry) => [
    ...(plan.intentId === undefined ? [] : [intentUrn(plan.intentId)]),
    ...(previous === undefined ? [] : [memoryUrn(previous.memory_id)]),
  ]
  const create = async (
    candidate: DistillationCandidate,
    kind: AtomicMemoryKind,
    previous?: DistillationLedgerEntry,
  ) => {
    const memory = await client.memoryNew({ ...call, kind, text: candidate.text, derivedFrom: derivedFrom(previous) })
    const verdict = await client.memoryAttest({ ...call, id: memory.id })
    if (!verdict.conforms) {
      throw new AtomicError("review_blocked", {
        operation: "memory attest",
        sideEffectsPossible: true,
        diagnostic: verdict.violations.join("\n"),
      })
    }
    const entry: DistillationLedgerEntry = {
      path: candidate.path,
      memory_id: memory.id,
      content_hash: distillationContentHash(candidate.text),
      status: "active",
      moved_at: now(),
      ...(plan.intentId === undefined ? {} : { intent_id: plan.intentId }),
    }
    upsert(entry)
    moves.push({
      path: candidate.path,
      memory_id: memory.id,
      status: "active",
      ...(previous === undefined ? {} : { previous_memory_id: previous.memory_id }),
    })
    return entry
  }
  const transition = async (previous: DistillationLedgerEntry, status: AtomicMemoryStatus, supersededBy?: string) => {
    await transitionAtomicMemoryStatus(client, { ...call, repository, id: previous.memory_id, status })
    upsert({
      ...previous,
      status,
      moved_at: now(),
      ...(supersededBy === undefined ? {} : { superseded_by: supersededBy }),
    })
    moves.push({ path: previous.path, memory_id: previous.memory_id, status })
  }
  try {
    for (const action of plan.actions) {
      switch (action.kind) {
        case "create":
          await create(action.candidate, action.memoryKind)
          break
        case "supersede": {
          const replacement = await create(action.candidate, action.memoryKind, action.previous)
          await transition(action.previous, "superseded", replacement.memory_id)
          break
        }
        case "retract":
          await transition(action.previous, "retracted")
          break
        case "keep":
          kept += 1
          break
        case "skip_private":
          skipped.push(action.path)
          break
        default: {
          const unreachable: never = action
          return unreachable
        }
      }
    }
  } finally {
    if (moves.length > 0) await ledger.write(entries)
  }
  return { moves, skipped_private: skipped, kept }
}

export type DistillationLedger = {
  read(): Promise<readonly DistillationLedgerEntry[]>
  write(entries: readonly DistillationLedgerEntry[]): Promise<void>
}

/** One ledger per repository, outside the checkout, so the vault never learns which local notes moved. */
export function distillationLedger(
  repository: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): DistillationLedger {
  const stateRoot =
    env["XDG_STATE_HOME"] ||
    (platform === "win32"
      ? env["LOCALAPPDATA"] || join(env["USERPROFILE"] || homedir(), "AppData", "Local")
      : join(homedir(), ".local", "state"))
  const dir = join(stateRoot, "oh-my-openagent", "atomic", "distillation")
  const path = join(dir, `${createHash("sha256").update(repository).digest("hex")}.json`)
  return {
    async read() {
      let raw: string
      try {
        raw = await readFile(path, "utf8")
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return []
        throw error
      }
      const parsed = DistillationLedgerSchema.safeParse(JSON.parse(raw))
      if (!parsed.success) {
        throw new AtomicError("invalid_response", {
          operation: "distillation ledger",
          sideEffectsPossible: false,
          message: `${path} is not a distillation ledger`,
        })
      }
      return parsed.data.entries
    },
    async write(entries) {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const tmp = join(dir, randomUUID())
      try {
        await writeFile(tmp, JSON.stringify({ schema_version: 1, entries }, null, 2), { mode: 0o600, flag: "wx" })
        await rename(tmp, path)
      } finally {
        await rm(tmp, { force: true })
      }
    },
  }
}
