import type { Dirent, Stats } from "node:fs"
import { cp, lstat, mkdtemp, readdir, rename, rm } from "node:fs/promises"
import { join, relative, sep } from "node:path"

// Codex fingerprints every plugin entry with symlink_metadata, including node_modules.
// Hooks use component CLIs directly; third-party regular npm shims must remain.
const NPM_BIN_PATH_SEGMENT = `${sep}node_modules${sep}.bin${sep}`

export async function finalizeCachedPluginPayload(pluginRoot: string): Promise<void> {
  const unsupported: string[] = []
  await materializeDirectory(pluginRoot, pluginRoot, unsupported)
  if (unsupported.length > 0) {
    throw new Error(`Codex plugin contains unsupported entry types: ${unsupported.sort().join(", ")}`)
  }
}

async function materializeDirectory(root: string, directory: string, unsupported: string[]): Promise<void> {
  for (const dirent of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, dirent.name)
    let entry: Dirent | Stats = dirent
    if (path.includes(NPM_BIN_PATH_SEGMENT) && !entry.isFile() && !entry.isDirectory()) {
      await rm(path, { recursive: true, force: true })
      continue
    }
    if (entry.isSymbolicLink()) {
      const staging = await mkdtemp(join(directory, ".omo-materialize-"))
      try {
        const copyPath = join(staging, "entry")
        await cp(path, copyPath, {
          recursive: true,
          dereference: true,
          filter: async (source) => {
            if (!source.includes(NPM_BIN_PATH_SEGMENT)) return true
            const sourceEntry = await lstat(source)
            return sourceEntry.isFile() || sourceEntry.isDirectory()
          },
        })
        await rm(path, { force: true, recursive: true })
        await rename(copyPath, path)
      } finally {
        await rm(staging, { recursive: true, force: true })
      }
      entry = await lstat(path)
    }
    if (entry.isDirectory()) await materializeDirectory(root, path, unsupported)
    else if (!entry.isFile()) unsupported.push(relative(root, path))
  }
}
