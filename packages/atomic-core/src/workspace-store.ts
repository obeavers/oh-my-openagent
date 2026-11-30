import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { lstat, open, readdir, rename, unlink } from "node:fs/promises"
import { join } from "node:path"
import { AtomicWorkspaceDescriptorSchema, type AtomicWorkspaceDescriptor, workspaceId } from "./workspace-descriptor"
import { absent, directory, sandboxCwd, workspaceError, workspaceRoots } from "./workspace-paths"

export const READ_FILE_FLAGS =
  constants.O_RDONLY |
  (process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))

export async function syncDirectory(dir: string): Promise<void> {
  if (process.platform === "win32") return
  await using parent = await open(dir, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  await parent.sync()
}

export async function readWorkspaceFile(path: string): Promise<string> {
  await using file = await open(path, READ_FILE_FLAGS)
  const stat = await file.stat()
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024) {
    throw workspaceError("unsafe_path", "workspace metadata", "Invalid workspace metadata file.")
  }
  return file.readFile("utf8")
}

export async function writeDurable(path: string, data: unknown) {
  const temporary = `${path}.${randomUUID()}.tmp`
  const dir = join(path, "..")
  try {
    {
      await using file = await open(temporary, "wx", 0o600)
      await file.writeFile(JSON.stringify(data))
      await file.sync()
    }
    await rename(temporary, path)
    await syncDirectory(dir)
  } finally {
    try {
      await unlink(temporary)
    } catch (error) {
      if (!absent(error)) throw error
    }
  }
}

export async function openWorkspaceStore(roots: Awaited<ReturnType<typeof workspaceRoots>>) {
  const journal = join(roots.state, "journal")
  await directory(journal, true)

  function paths(id: string) {
    if (!workspaceId.safeParse(id).success) throw workspaceError("unsafe_path", "descriptor", "Invalid workspace ID.")
    const base_dir = join(roots.sandboxes, id)
    return { base_dir, sandbox_dir: join(base_dir, "tree"), file: join(roots.state, `${id}.json`) }
  }

  function validate(id: string, value: unknown): AtomicWorkspaceDescriptor {
    const parsed = AtomicWorkspaceDescriptorSchema.safeParse(value)
    const expected = paths(id)
    if (
      !parsed.success ||
      parsed.data.workspace_id !== id ||
      parsed.data.view !== id ||
      parsed.data.target_view === id ||
      parsed.data.source_view === id ||
      parsed.data.repository_root !== roots.repository ||
      parsed.data.base_dir !== expected.base_dir ||
      parsed.data.sandbox_dir !== expected.sandbox_dir
    ) {
      throw workspaceError(
        "ownership_mismatch",
        "descriptor",
        "Descriptor does not identify this registered workspace.",
      )
    }
    sandboxCwd(expected.sandbox_dir, parsed.data.relative_cwd)
    return parsed.data
  }

  async function load(id: string) {
    const { file } = paths(id)
    await directory(roots.state)
    return validate(id, JSON.parse(await readWorkspaceFile(file)))
  }

  async function event(descriptor: AtomicWorkspaceDescriptor, detail: unknown = null) {
    await directory(journal)
    await writeDurable(join(journal, `${descriptor.operation_id}.${randomUUID()}.json`), {
      at: new Date().toISOString(),
      descriptor,
      detail,
    })
  }

  return {
    roots,
    paths,
    load,
    event,
    async ids() {
      await directory(roots.state)
      return (await readdir(roots.state))
        .filter((entry) => entry.endsWith(".json"))
        .map((entry) => entry.slice(0, -5))
        .filter((id) => workspaceId.safeParse(id).success)
        .sort()
    },
    async save(descriptor: AtomicWorkspaceDescriptor, detail?: unknown) {
      const valid = validate(descriptor.workspace_id, descriptor)
      const { file } = paths(valid.workspace_id)
      await directory(roots.state)
      try {
        const stat = await lstat(file)
        if (!stat.isFile() || stat.nlink !== 1) {
          throw workspaceError("unsafe_path", "descriptor", "Descriptor is not a private regular file.")
        }
      } catch (error) {
        if (!absent(error)) throw error
      }
      await event(valid, detail)
      await writeDurable(file, valid)
      return valid
    },
  }
}

export type WorkspaceStore = Awaited<ReturnType<typeof openWorkspaceStore>>
