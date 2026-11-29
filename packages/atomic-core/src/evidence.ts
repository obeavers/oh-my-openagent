import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { lstat, readdir, realpath } from "node:fs/promises"
import { join, relative } from "node:path"
import * as z from "zod"
import type { AtomicClient } from "./client"
import type { AtomicCallOptions } from "./client-runner"
import { AtomicError } from "./errors"

const MAX_FILES = 256
const MAX_FILE_BYTES = 64 * 1024 * 1024
const evidencePrefix = ".omo/evidence/"
export const AtomicEvidencePathSchema = z
  .string()
  .max(512)
  .refine(
    (path) =>
      path.startsWith(evidencePrefix) &&
      !/[\\:\p{Cc}\p{Zl}\p{Zp}]/u.test(path) &&
      path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== ".."),
  )
const hash = z.string().regex(/^[A-Z2-7]{52}$/)
export const AtomicEvidenceManifestSchema = z.strictObject({
  view: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u),
  view_state: hash,
  change_hashes: z.array(hash).min(1).max(100),
  files: z
    .array(z.strictObject({ path: AtomicEvidencePathSchema, sha256: z.string().regex(/^[a-f0-9]{64}$/) }))
    .min(1)
    .max(MAX_FILES),
})
type Manifest = z.infer<typeof AtomicEvidenceManifestSchema>
type FileDigest = Manifest["files"][number]
type EvidenceCall = AtomicCallOptions & { readonly repository: string; readonly evidenceDir: string }
type EvidenceClient = Pick<AtomicClient, "status" | "log">

function artifactError(path: string, reason: string): AtomicError {
  return new AtomicError("evidence_artifact_drift", {
    operation: "evidence artifacts",
    sideEffectsPossible: false,
    message: `Evidence artifact ${reason}: ${path}`,
  })
}

function viewError(message: string): AtomicError {
  return new AtomicError("evidence_view_drift", {
    operation: "evidence view",
    sideEffectsPossible: false,
    message,
  })
}

async function readPin(client: EvidenceClient, call: EvidenceCall) {
  const status = await client.status(call)
  if (relative(call.repository, await realpath(status.repository_root)) !== "") {
    throw viewError("The Atomic checkout changed while checking evidence.")
  }
  const dirty = status.entries.find(({ status }) => status !== "untracked" && status !== "ignored")
  if (dirty) throw viewError(`Record or restore the tracked change before checking evidence: ${dirty.path}`)
  return { view: status.view, view_state: status.state }
}

async function digestFiles(call: EvidenceCall): Promise<FileDigest[]> {
  const files: FileDigest[] = []
  async function visit(path: string): Promise<void> {
    if (!AtomicEvidencePathSchema.safeParse(path).success) {
      throw artifactError(JSON.stringify(path), "path is invalid")
    }
    const absolute = join(call.repository, path)
    try {
      call.signal?.throwIfAborted()
      const stat = await lstat(absolute)
      if (stat.isSymbolicLink() || relative(absolute, await realpath(absolute)) !== "") {
        throw artifactError(path, "must not traverse a symbolic link")
      }
      if (stat.isDirectory()) {
        for (const entry of (await readdir(absolute)).sort()) await visit(`${path}/${entry}`)
        return
      }
      if (!stat.isFile() || stat.nlink !== 1) throw artifactError(path, "must be a regular, unlinked file")
      if (files.length === MAX_FILES) throw artifactError(path, "exceeds the manifest file count limit")
      if (stat.size > MAX_FILE_BYTES) throw artifactError(path, "exceeds the file size limit")
      const digest = createHash("sha256")
      let bytes = 0
      for await (const chunk of createReadStream(absolute, { signal: call.signal })) {
        bytes += chunk.length
        if (bytes > MAX_FILE_BYTES) throw artifactError(path, "exceeds the file size limit")
        digest.update(chunk)
      }
      const after = await lstat(absolute)
      if (stat.ino !== after.ino || stat.dev !== after.dev || stat.ctimeMs !== after.ctimeMs || bytes !== stat.size) {
        throw artifactError(path, "changed while being read")
      }
      files.push({ path, sha256: digest.digest("hex") })
    } catch (error) {
      if (error instanceof AtomicError) throw error
      if (call.signal?.aborted) {
        throw new AtomicError("cancelled", { operation: "evidence artifacts", sideEffectsPossible: false })
      }
      if (error instanceof Error && "code" in error) throw artifactError(path, "could not be read")
      throw error
    }
  }
  await visit(call.evidenceDir)
  if (files.some(({ path }) => path === call.evidenceDir)) {
    throw artifactError(call.evidenceDir, "must be a directory")
  }
  return files
}

function assertSamePin(expected: Pick<Manifest, "view" | "view_state">, actual: typeof expected): void {
  if (expected.view !== actual.view || expected.view_state !== actual.view_state) {
    throw viewError(
      `Atomic view state drifted: expected ${expected.view} (${expected.view_state}), got ${actual.view} (${actual.view_state}).`,
    )
  }
}

export async function createEvidenceManifest(
  client: EvidenceClient,
  call: EvidenceCall & { readonly limit: number },
): Promise<Manifest> {
  const pin = await readPin(client, call)
  const changes = await client.log({ ...call, view: pin.view, limit: call.limit })
  const files = await digestFiles(call)
  if (!files.length) throw artifactError(call.evidenceDir, "directory is empty")
  assertSamePin(pin, await readPin(client, call))
  const parsed = AtomicEvidenceManifestSchema.safeParse({
    ...pin,
    change_hashes: changes.map(({ hash }) => hash),
    files,
  })
  if (!parsed.success) {
    throw new AtomicError("invalid_response", { operation: "evidence manifest", sideEffectsPossible: false })
  }
  return parsed.data
}

export async function verifyEvidenceManifest(
  client: EvidenceClient,
  call: EvidenceCall & { readonly manifest: Manifest },
) {
  const { manifest } = call
  const pin = await readPin(client, call)
  assertSamePin(manifest, pin)
  const changes = await client.log({ ...call, view: pin.view, limit: manifest.change_hashes.length })
  if (changes.map(({ hash }) => hash).join(",") !== manifest.change_hashes.join(",")) {
    throw viewError("The manifest's change hashes do not match the recorded view history.")
  }
  const files = new Map((await digestFiles(call)).map(({ path, sha256 }) => [path, sha256]))
  for (const { path, sha256 } of manifest.files) {
    if (files.get(path) !== sha256) throw artifactError(path, "is missing or has a different checksum")
    files.delete(path)
  }
  for (const path of files.keys()) throw artifactError(path, "was added after capture")
  assertSamePin(pin, await readPin(client, call))
  return { verified: true } as const
}

export function renderEvidenceProof(manifest: Manifest): string {
  // Indented code blocks keep paths and view names literal in Markdown.
  return [
    "## QA & Evidence",
    "",
    `    View: ${manifest.view}`,
    `    View Merkle: ${manifest.view_state}`,
    ...manifest.change_hashes.map((hash) => `    Change: ${hash}`),
    "",
    "Artifact checksums (`sha256sum` format):",
    "",
    ...manifest.files.map(({ path, sha256 }) => `    ${sha256}  ${path}`),
    "",
  ].join("\n")
}
