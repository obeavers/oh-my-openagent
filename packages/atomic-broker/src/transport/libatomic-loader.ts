import { createHash } from "node:crypto"
import { readFile, realpath } from "node:fs/promises"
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

export type LibatomicLocation =
  | { readonly kind: "found"; readonly library: string; readonly descriptorSha256: string }
  | { readonly kind: "unavailable"; readonly reason: string }

export type LibatomicLoad =
  | { readonly kind: "loaded"; readonly addon: LibatomicAddon; readonly library: string }
  | { readonly kind: "unavailable"; readonly reason: string }

const MANIFEST_NAME = "libatomic-runtime.json"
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
  if (basename(manifest.library) !== manifest.library)
    return unavailable(`${MANIFEST_NAME} names a library outside ${runtime}`)
  const library = join(runtime, manifest.library)
  try {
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
  dlopen: LibatomicDlopen = (module, filename) => process.dlopen(module, filename),
): LibatomicLoad {
  const module: { exports: unknown } = { exports: {} }
  try {
    dlopen(module, location.library)
  } catch (error) {
    return unavailable(`libatomic failed to load: ${error instanceof Error ? error.message : String(error)}`)
  }
  const addon = module.exports
  if (!isLibatomicAddon(addon)) return unavailable("libatomic loaded without the call and descriptor exports")
  if (sha256(addon.descriptor()) !== location.descriptorSha256)
    return unavailable(`the libatomic contract descriptor does not match ${MANIFEST_NAME}`)
  return { kind: "loaded", addon, library: location.library }
}
