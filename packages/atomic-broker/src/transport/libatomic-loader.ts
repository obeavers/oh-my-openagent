import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { lstat, readFile, realpath } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import * as z from "zod"

/** The Node-API surface of libatomic (`libatomic/src/node.rs`): one protobuf call and the contract descriptor. */
export type LibatomicAddon = {
  call(method: string, request: Uint8Array): Promise<Uint8Array>
  descriptor(): Uint8Array
}

export type LibatomicHost = {
  readonly platform: string
  readonly arch: string
  readonly nodeApiVersion: number
}

export type LibatomicDlopen = (module: { exports: unknown }, filename: string) => void

export type LibatomicPreflight = (
  library: string,
) => { readonly ok: true } | { readonly ok: false; readonly reason: string }

export type LibatomicLocation =
  | { readonly kind: "found"; readonly library: string; readonly descriptorSha256: string }
  | { readonly kind: "unavailable"; readonly reason: string }

export type LibatomicLoad =
  | { readonly kind: "loaded"; readonly addon: LibatomicAddon; readonly library: string }
  | { readonly kind: "unavailable"; readonly reason: string }

const MANIFEST_NAME = "libatomic-runtime.json"
const PREFLIGHT_TIMEOUT_MS = 3_000
const JS_RUNTIME_BASENAMES = new Set(["bun", "bun.exe", "node", "node.exe"])
const preflightCache = new Map<string, { readonly ok: true } | { readonly ok: false; readonly reason: string }>()
const Manifest = z.object({
  schemaVersion: z.literal(1),
  version: z.string(),
  platform: z.string(),
  arch: z.string(),
  nodeApiVersion: z.number().int().positive(),
  library: z.string().min(1),
  librarySha256: z.string(),
  descriptorSha256: z.string(),
})

const unavailable = (reason: string) => ({ kind: "unavailable" as const, reason })
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
const missing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT"

function isLibatomicAddon(value: unknown): value is LibatomicAddon {
  if (typeof value !== "object" || value === null) return false
  return typeof Reflect.get(value, "call") === "function" && typeof Reflect.get(value, "descriptor") === "function"
}

function isSafeLibraryFilename(name: string): boolean {
  if (name === "." || name === "..") return false
  if (name.includes("/") || name.includes("\\")) return false
  return basename(name) === name
}

function isJsRuntimeExecutable(execPath: string): boolean {
  return JS_RUNTIME_BASENAMES.has(basename(execPath).toLowerCase())
}

type PreflightRuntime =
  | { readonly ok: true; readonly execPath: string; readonly env: NodeJS.ProcessEnv }
  | { readonly ok: false; readonly reason: string }

export function resolvePreflightRuntime(
  execPath = process.execPath,
  options: {
    readonly currentExecPath?: string
    readonly versions?: Readonly<Record<string, string | undefined>>
    readonly env?: NodeJS.ProcessEnv
  } = {},
): PreflightRuntime {
  const env = options.env ?? process.env
  if (isJsRuntimeExecutable(execPath)) {
    return { ok: true, execPath, env }
  }
  const currentExecPath = options.currentExecPath ?? process.execPath
  const versions = options.versions ?? process.versions
  if (typeof versions.bun === "string" && execPath === currentExecPath) {
    return { ok: true, execPath, env: { ...env, BUN_BE_BUN: "1" } }
  }
  return {
    ok: false,
    reason: `libatomic failed to load: preflight requires a Node or Bun runtime executable (got ${basename(execPath)})`,
  }
}

function runPreflightProbe(
  library: string,
  execPath = process.execPath,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const runtime = resolvePreflightRuntime(execPath)
  if (!runtime.ok) return runtime
  const probeScript =
    "const m={exports:{}};process.dlopen(m,process.argv[1]);if(!m.exports||typeof m.exports.call!=='function'||typeof m.exports.descriptor!=='function'){process.exit(2)}m.exports.descriptor();"
  try {
    const result = spawnSync(runtime.execPath, ["-e", probeScript, library], {
      timeout: PREFLIGHT_TIMEOUT_MS,
      stdio: ["ignore", "ignore", "pipe"],
      encoding: "utf8",
      env: runtime.env,
    })
    if (result.error) {
      return { ok: false, reason: `libatomic failed to load: ${result.error.message}` }
    }
    if (result.signal) {
      return { ok: false, reason: `libatomic failed to load: preflight terminated by signal ${result.signal}` }
    }
    if (result.status !== 0) {
      const detail = result.stderr?.trim()
      return {
        ok: false,
        reason: `libatomic failed to load: ${detail && detail.length > 0 ? detail : `preflight exited with code ${result.status}`}`,
      }
    }
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      reason: `libatomic failed to load: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/**
 * Finds the libatomic that ships in the runtime directory of the Atomic executable and checks it against
 * its manifest. Nothing is loaded here, so doctor can report the result without running native code.
 */
export async function locateLibatomic(input: {
  executable: string
  version: string
  host: LibatomicHost
}): Promise<LibatomicLocation> {
  const runtime = dirname(await realpath(input.executable))
  let manifest: z.infer<typeof Manifest>
  try {
    const parsed = Manifest.safeParse(JSON.parse(await readFile(join(runtime, MANIFEST_NAME), "utf8")))
    if (!parsed.success) return unavailable(`${MANIFEST_NAME} in ${runtime} is not a supported libatomic manifest`)
    manifest = parsed.data
  } catch (error) {
    if (missing(error)) return unavailable(`${MANIFEST_NAME} not found in ${runtime}`)
    if (error instanceof SyntaxError) return unavailable(`${MANIFEST_NAME} in ${runtime} is not valid JSON`)
    throw error
  }
  if (manifest.version !== input.version)
    return unavailable(`libatomic ${manifest.version} does not match atomic ${input.version}`)
  if (manifest.platform !== input.host.platform || manifest.arch !== input.host.arch)
    return unavailable(
      `libatomic targets ${manifest.platform}-${manifest.arch}; this process runs ${input.host.platform}-${input.host.arch}`,
    )
  if (!(input.host.nodeApiVersion >= manifest.nodeApiVersion))
    return unavailable(
      `libatomic needs Node-API ${manifest.nodeApiVersion}; this runtime provides ${Number.isFinite(input.host.nodeApiVersion) ? input.host.nodeApiVersion : "none"}`,
    )
  if (!isSafeLibraryFilename(manifest.library))
    return unavailable(`${MANIFEST_NAME} names a library outside ${runtime}`)
  const library = join(runtime, manifest.library)
  try {
    const info = await lstat(library)
    if (info.isSymbolicLink() || !info.isFile()) return unavailable(`${library} must be a regular file in ${runtime}`)
    if (dirname(await realpath(library)) !== runtime)
      return unavailable(`${MANIFEST_NAME} names a library outside ${runtime}`)
    if (sha256(await readFile(library)) !== manifest.librarySha256)
      return unavailable(`${library} does not match the checksum in ${MANIFEST_NAME}`)
  } catch (error) {
    if (missing(error)) return unavailable(`${library} is missing`)
    throw error
  }
  return { kind: "found", library, descriptorSha256: manifest.descriptorSha256 }
}

/** Loads a located libatomic into this process. Every failure is a typed result, never a thrown error. */
export function loadLibatomic(
  location: Extract<LibatomicLocation, { kind: "found" }>,
  dlopen?: LibatomicDlopen,
  preflight?: LibatomicPreflight,
): LibatomicLoad {
  if (preflight !== undefined) {
    const check = preflight(location.library)
    if (!check.ok) return unavailable(check.reason)
  } else if (dlopen === undefined) {
    const cacheKey = `${location.library}\0${location.descriptorSha256}`
    const cached = preflightCache.get(cacheKey)
    const check = cached ?? runPreflightProbe(location.library)
    if (cached === undefined) preflightCache.set(cacheKey, check)
    if (!check.ok) return unavailable(check.reason)
  }
  const loader: LibatomicDlopen = dlopen ?? ((module, filename) => process.dlopen(module, filename))
  const module: { exports: unknown } = { exports: {} }
  try {
    loader(module, location.library)
  } catch (error) {
    return unavailable(`libatomic failed to load: ${error instanceof Error ? error.message : String(error)}`)
  }
  const addon = module.exports
  if (!isLibatomicAddon(addon)) return unavailable("libatomic loaded without the call and descriptor exports")
  let descriptor: unknown
  try {
    descriptor = addon.descriptor()
  } catch (error) {
    return unavailable(`libatomic descriptor failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!(descriptor instanceof Uint8Array)) return unavailable("libatomic descriptor did not return a byte array")
  if (sha256(descriptor) !== location.descriptorSha256)
    return unavailable(`the libatomic contract descriptor does not match ${MANIFEST_NAME}`)
  return { kind: "loaded", addon, library: location.library }
}
