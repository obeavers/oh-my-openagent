import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AtomicSpawn, AtomicSpawnOutcome, AtomicSpawnRequest } from "@oh-my-opencode/atomic-core"
import type { LibatomicAddon } from "../transport/libatomic-loader"
import { lengthDelimitedField } from "../transport/protobuf-wire"

const CLI_CAPTURES = join(import.meta.dirname, "../../../atomic-core/src/__fixtures__/0.22.1")
const CAPTURE_BY_COMMAND: Readonly<Record<string, string>> = {
  "--version": "version.txt",
  status: "status-json.txt",
  "identity whoami": "identity-whoami.txt",
  "agent status": "agent-status-json.txt",
  "agent attest": "agent-attest-pending.txt",
  "view list": "view-list-json.txt",
  "query plan": "query-plan.json",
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

export function fakeLibatomic(reply: (request: Uint8Array) => Uint8Array | Promise<Uint8Array>) {
  const calls: { method: string; request: Buffer }[] = []
  const addon: LibatomicAddon = {
    descriptor: () => Buffer.from("descriptor"),
    async call(method, request) {
      calls.push({ method, request: Buffer.from(request) })
      if (method.endsWith("/ResolveRepository")) return lengthDelimitedField(1, Buffer.from("repository-ref"))
      return reply(request)
    },
  }
  return { addon, calls }
}

export const planReply = (document: string) =>
  lengthDelimitedField(5, Buffer.from(JSON.stringify(JSON.parse(document))))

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
