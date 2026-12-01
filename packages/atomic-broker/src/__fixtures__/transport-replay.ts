import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AtomicSpawn, AtomicSpawnOutcome, AtomicSpawnRequest } from "@oh-my-opencode/atomic-core"
import type { LibatomicAddon } from "../transport/libatomic-loader"
import { boolField, lengthDelimitedField, stringField, varintField } from "../transport/protobuf-wire"

const CLI_CAPTURES = join(import.meta.dirname, "../../../atomic-core/src/__fixtures__/0.22.1")
const CAPTURE_BY_COMMAND: Readonly<Record<string, string>> = {
  "--version": "version.txt",
  status: "status-json.txt",
  "identity whoami": "identity-whoami.txt",
  "agent status": "agent-status-json.txt",
  "agent attest": "agent-attest-pending.txt",
  "view list": "view-list-json.txt",
  "query plan": "query-plan.json",
  "query search": "query-search-json.txt",
  "query code": "query-code-json.txt",
  "query callers": "query-callers-json.txt",
  "query neighbors": "query-neighbors-json.txt",
  "query entities": "query-entities-json.txt",
  "vault context": "vault-context-json.txt",
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
const STATUS_CODE_TO_ENUM: Readonly<Record<string, number>> = {
  modified: 1,
  deleted: 2,
  untracked: 3,
  added: 4,
  conflicted: 5,
  pending_untrack: 6,
}

function decodeBase32(encoded: string): Buffer {
  let bits = 0
  let value = 0
  const bytes: number[] = []
  for (const ch of encoded) {
    const idx = BASE32_ALPHABET.indexOf(ch)
    if (idx < 0) throw new Error(`invalid base32 char ${ch}`)
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      bits -= 8
      bytes.push((value >>> bits) & 0xff)
    }
  }
  return Buffer.from(bytes)
}

export const cliCapture = (name: string) => readFileSync(join(CLI_CAPTURES, name), "utf8")
export const libatomicCapture = (name: string) =>
  readFileSync(join(import.meta.dirname, "libatomic-0.22.1", name), "utf8")
export const exited = (stdout: string, exitCode = 0, stderr = ""): AtomicSpawnOutcome => ({
  kind: "exited",
  exitCode,
  stdout,
  stderr,
})
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

export function temporaryRoot(prefix: string): string {
  return realpathSync.native(mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), prefix)))
}

export function replayCli(override?: (request: AtomicSpawnRequest) => AtomicSpawnOutcome | undefined) {
  const requests: AtomicSpawnRequest[] = []
  const spawn: AtomicSpawn = async (request) => {
    requests.push(request)
    const overridden = override?.(request)
    if (overridden !== undefined) return overridden
    const capture = CAPTURE_BY_COMMAND[request.args.slice(0, 2).join(" ")] ?? CAPTURE_BY_COMMAND[request.args[0] ?? ""]
    return capture === undefined ? exited("", 3, cliCapture("not-repository.stderr.txt")) : exited(cliCapture(capture))
  }
  return { spawn, requests }
}

function resolveReply(rootPath: string, repositoryRef = "repository-ref"): Buffer {
  return Buffer.concat([
    lengthDelimitedField(1, Buffer.from(repositoryRef)),
    lengthDelimitedField(3, stringField(2, rootPath)),
  ])
}

export function statusReply(document: string): Buffer {
  const parsed = JSON.parse(document) as {
    view: string
    state: string
    stale_index_count: number
    needs_reindex: boolean
    entries: { path: string; status: string; details: string | null }[]
  }
  const parts: Buffer[] = [
    stringField(1, parsed.view),
    lengthDelimitedField(2, lengthDelimitedField(1, decodeBase32(parsed.state))),
  ]
  for (const entry of parsed.entries) {
    const code = STATUS_CODE_TO_ENUM[entry.status]
    if (code === undefined) throw new Error(`unknown fixture status ${entry.status}`)
    const entryParts: Buffer[] = [stringField(1, entry.path), varintField(2, code)]
    if (entry.details !== null && entry.details.length > 0) entryParts.push(stringField(6, entry.details))
    parts.push(lengthDelimitedField(3, Buffer.concat(entryParts)))
  }
  if (parsed.stale_index_count !== 0) parts.push(varintField(9, parsed.stale_index_count))
  if (parsed.needs_reindex) parts.push(boolField(11, true))
  return Buffer.concat(parts)
}

export function fakeLibatomic(
  reply: (request: Uint8Array, method: string) => Uint8Array | Promise<Uint8Array>,
  options: { readonly rootPath?: string; readonly resolveRaw?: Uint8Array } = {},
) {
  const defaultRoot = (JSON.parse(cliCapture("status-json.txt")) as { repository_root: string }).repository_root
  const calls: { method: string; request: Buffer }[] = []
  const addon: LibatomicAddon = {
    descriptor: () => Buffer.from("descriptor"),
    async call(method, request) {
      calls.push({ method, request: Buffer.from(request) })
      if (method.endsWith("/ResolveRepository")) {
        return options.resolveRaw ?? resolveReply(options.rootPath ?? defaultRoot)
      }
      return reply(request, method)
    },
  }
  return { addon, calls }
}

export const planReply = (document: string) =>
  lengthDelimitedField(5, Buffer.from(JSON.stringify(JSON.parse(document))))

function doubleField(field: number, value: number): Buffer {
  const bytes = Buffer.alloc(8)
  bytes.writeDoubleLE(value, 0)
  return Buffer.concat([Buffer.from([field * 8 + 1]), bytes])
}

export function vaultContextReply(document: string): Buffer {
  const parsed = JSON.parse(document) as {
    memories: {
      memory_id: string
      kg_node_id?: string
      revision_hash: string
      content_hash: string
      path: string
      name: string
      kind: string
      status: string
      score: number
      why_matched: string
      body: string
      preview: string
      updated_at: string
      introduced_by: number
      recorded: boolean
      truncated: boolean
    }[]
  }
  const items = parsed.memories.map((item) => {
    const parts: Buffer[] = [
      stringField(1, item.memory_id),
      ...(item.kg_node_id !== undefined ? [stringField(2, item.kg_node_id)] : []),
      stringField(3, item.revision_hash),
      stringField(4, item.content_hash),
      stringField(5, item.path),
      stringField(6, item.name),
      stringField(7, item.kind),
      stringField(8, item.status),
      doubleField(9, item.score),
      stringField(10, item.why_matched),
      stringField(11, item.body),
      stringField(12, item.preview),
      stringField(13, item.updated_at),
      varintField(14, item.introduced_by),
      boolField(15, item.recorded),
      boolField(16, item.truncated),
    ]
    return lengthDelimitedField(2, Buffer.concat(parts))
  })
  return Buffer.concat(items)
}

export function libatomicRuntime(root: string, manifest: Record<string, unknown> = {}): string {
  const library = Buffer.from("stand-in library")
  writeFileSync(join(root, "atomic"), "", { mode: 0o700 })
  writeFileSync(join(root, "libatomic.dylib"), library)
  writeFileSync(
    join(root, "libatomic-runtime.json"),
    JSON.stringify({
      schemaVersion: 1,
      version: "0.22.1",
      platform: process.platform,
      arch: process.arch,
      nodeApiVersion: 8,
      library: "libatomic.dylib",
      librarySha256: sha256(library),
      descriptorSha256: sha256(Buffer.from("descriptor")),
      ...manifest,
    }),
  )
  return join(root, "atomic")
}
