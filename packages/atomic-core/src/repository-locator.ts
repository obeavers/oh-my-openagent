import { lstat, realpath } from "node:fs/promises"
import { dirname, join, isAbsolute } from "node:path"
import * as z from "zod"
import { readWorkspaceFile } from "./workspace-store"
import { absent } from "./workspace-paths"
export const REPOSITORY_MARKERS = [".atomic-sandbox", ".atomic", ".git"] as const
export const AtomicSandboxMarker = z.object({ canonical: z.string().refine(isAbsolute), view: z.string().min(1) })
export async function locateAtomicRepository(cwd: string) {
  for (let at = await realpath(cwd); ; at = dirname(at)) {
    for (const marker of REPOSITORY_MARKERS) {
      if (marker === ".git") continue
      const file = join(at, marker)
      const info = await lstat(file).catch((e: unknown) => {
        if (absent(e)) return undefined
        throw e
      })
      if (!info) continue
      if (marker === ".atomic" && info.isDirectory()) return { repository: at, checkout: at }
      if (marker === ".atomic-sandbox" && info.isFile()) {
        const { canonical } = AtomicSandboxMarker.parse(JSON.parse(await readWorkspaceFile(file)))
        return { repository: await realpath(canonical), checkout: at }
      }
      return undefined
    }
    if (at === dirname(at)) return undefined
  }
}
