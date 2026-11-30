import { readdir, stat } from "node:fs/promises"
import { extname, join } from "node:path"
import { absent } from "./workspace-paths"

const SHAPE_EXTENSIONS = new Set([".ttl", ".shacl", ".trig", ".nq", ".nt"])

/**
 * Checks whether the repository has a `.atomic/shapes` directory.
 * Note: Atomic 0.22.1 evaluates 9 built-in SHACL publication shapes even when this directory is absent.
 */
export async function hasAtomicPublicationShapes(repository: string): Promise<boolean> {
  try {
    return (await stat(join(repository, ".atomic", "shapes"))).isDirectory()
  } catch (error) {
    if (absent(error)) return false
    throw error
  }
}

/** True when `.atomic/shapes` contains at least one RDF/SHACL shape file (`.ttl`, `.shacl`, `.trig`, `.nq`, `.nt`). */
export async function hasCustomAtomicShapes(repository: string): Promise<boolean> {
  const dir = join(repository, ".atomic", "shapes")
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isFile() && SHAPE_EXTENSIONS.has(extname(entry.name).toLowerCase())) return true
    }
    return false
  } catch (error) {
    if (absent(error)) return false
    throw error
  }
}
