import { createHash } from "node:crypto"
import { lstat, mkdir, realpath } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { AtomicError, type AtomicErrorCode } from "./errors"
import { workspaceId } from "./workspace-descriptor"

export function workspaceError(code: AtomicErrorCode, operation: string, message: string, sideEffectsPossible = false) {
  return new AtomicError(code, { operation, message, sideEffectsPossible })
}

export function absent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}

export function digest(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex")
}

export function contains(root: string, path: string): boolean {
  const rel = relative(root, path)
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`)
}

export function matchesSandboxLayout(path: string) {
  return (
    basename(path) === "tree" &&
    workspaceId.safeParse(basename(dirname(path))).success &&
    /^[0-9a-f]{64}$/.test(basename(dirname(dirname(path))))
  )
}

export async function directory(path: string, create = false): Promise<boolean> {
  if (create) {
    try {
      await mkdir(path, { mode: 0o700 })
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error
    }
  }
  try {
    if ((await lstat(path)).isDirectory() && (await realpath(path)) === path) return true
    throw workspaceError("unsafe_path", "workspace path", "Workspace directory is not a canonical directory.")
  } catch (error) {
    if (absent(error)) return false
    throw error
  }
}

export async function sandboxParent(home: string, repository: string, configured?: string) {
  const standard = join(home, ".omo", "atomic", "wt")
  if (configured !== undefined) {
    if (
      !isAbsolute(configured) ||
      resolve(configured) !== configured ||
      contains(repository, configured) ||
      contains(configured, repository) ||
      contains(configured, home) ||
      (contains(join(home, ".omo"), configured) && configured !== standard)
    ) {
      throw workspaceError(
        "unsafe_path",
        "sandbox_root",
        "Choose a private sandbox root outside the repository and OmO state.",
      )
    }
    if (!(await directory(configured)) && !(await directory(dirname(configured))))
      throw workspaceError(
        "unsafe_path",
        "sandbox_root",
        "The sandbox root needs an existing canonical parent directory.",
      )
    return configured
  }
  let ancestor = standard
  while (!(await directory(ancestor))) ancestor = dirname(ancestor)
  const device = (await lstat(repository)).dev
  if (device === (await lstat(ancestor)).dev) return standard
  const sibling = join(dirname(repository), ".atomic-sandboxes")
  if ((await lstat(dirname(repository))).dev !== device || sibling === repository)
    throw workspaceError(
      "unsafe_path",
      "sandbox_root",
      "Configure a private sandbox_root on the repository filesystem.",
    )
  return sibling
}

export async function workspaceRoots(input: {
  readonly home: string
  readonly repository: string
  readonly sandboxRoot?: string
}) {
  const home = await realpath(input.home)
  const repository = await realpath(input.repository)
  const omo = join(home, ".omo")
  const atomic = join(omo, "atomic")
  if (repository === home || contains(repository, atomic) || contains(atomic, repository)) {
    throw workspaceError(
      "unsafe_path",
      "workspace roots",
      "Use a repository distinct from HOME and outside the Atomic state root.",
    )
  }
  const repoKey = digest(repository)
  const state = join(atomic, "state")
  const locks = join(atomic, "locks")
  const worktrees = await sandboxParent(home, repository, input.sandboxRoot)
  const roots = {
    home,
    repository,
    state: join(state, repoKey),
    lock: join(locks, repoKey),
    sandboxes: join(worktrees, repoKey),
    context: join(atomic, "context"),
  }
  for (const path of [omo, atomic, state, roots.state, locks, roots.lock, worktrees, roots.sandboxes, roots.context]) {
    await directory(path, true)
    const info = await lstat(path)
    if (info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0) {
      throw workspaceError("unsafe_path", "workspace roots", "Atomic state must not be writable by another account.")
    }
  }
  return roots
}

export function sandboxCwd(base: string, cwd: string): string {
  const path = resolve(base, cwd)
  if (isAbsolute(cwd) || !contains(base, path) || cwd.split(/[\\/]/).includes("..")) {
    throw workspaceError("unsafe_path", "workspace cwd", "Invalid repository-relative workspace directory.")
  }
  return path
}
