import { stat } from "node:fs/promises"
import { join } from "node:path"
import { absent } from "./workspace-paths"

export async function hasAtomicPublicationShapes(repository: string): Promise<boolean> {
  try {
    return (await stat(join(repository, ".atomic", "shapes"))).isDirectory()
  } catch (error) {
    if (absent(error)) return false
    throw error
  }
}
