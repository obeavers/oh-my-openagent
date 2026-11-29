import { existsSync, realpathSync } from "node:fs"
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path"

const EDIT_TOOLS = new Set(["edit", "multiedit", "write", "patch", "apply_patch", "notebookedit"])
const PATH_KEYS = ["filePath", "file_path", "path", "notebook_path"] as const
const PATCH_HEADER = /^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm
const DEFAULT_LIMIT = 8

function candidates(input: unknown, tool: string): string[] {
  if (typeof input !== "object" || input === null) return []
  const record: Record<string, unknown> = Object.fromEntries(Object.entries(input))
  const found: string[] = []
  for (const key of PATH_KEYS) {
    const value = record[key]
    if (typeof value === "string") found.push(value)
  }
  if (tool === "apply_patch" || tool === "patch") {
    for (const value of [record.patchText, record.patch, record.input]) {
      if (typeof value !== "string") continue
      for (const match of value.matchAll(PATCH_HEADER)) found.push((match[1] ?? match[2] ?? "").trim())
    }
  }
  return found
}

function canonical(path: string): string {
  try {
    return realpathSync(path)
  } catch (error) {
    const parent = dirname(path)
    if (parent === path || !(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") return path
    return join(canonical(parent), basename(path))
  }
}

function checkoutRoot(repository: string, cwd: string) {
  for (let at = cwd; at !== repository; at = dirname(at)) {
    if (existsSync(join(at, ".atomic-sandbox"))) return at
    if (dirname(at) === at) break
  }
  return repository
}

function toRepositoryPath(root: string, cwd: string, candidate: string): string | undefined {
  if (candidate.length === 0 || candidate.includes("\0")) return undefined
  const path = relative(root, canonical(resolve(cwd, candidate)))
  if (path === "" || isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`)) return undefined
  return path.split(sep).join(posix.sep)
}

type EditCall = { readonly repository: string; readonly cwd: string; readonly tool: string; readonly input: unknown }

export function resolveAtomicEditedPaths(call: EditCall): readonly string[] {
  const tool = call.tool.toLowerCase()
  if (!EDIT_TOOLS.has(tool)) return []
  const cwd = canonical(resolve(call.cwd))
  const root = checkoutRoot(canonical(resolve(call.repository)), cwd)
  return candidates(call.input, tool).flatMap((candidate) => {
    const path = toRepositoryPath(root, cwd, candidate)
    return path === undefined ? [] : [path]
  })
}

export function createAtomicEditedFiles(limit = DEFAULT_LIMIT, previous: readonly string[] = []) {
  let recent = previous.slice(0, limit)
  return {
    note(call: EditCall) {
      const paths = resolveAtomicEditedPaths(call)
      if (paths.length === 0) return
      recent = [...new Set([...paths, ...recent])].slice(0, limit)
    },
    list: (): readonly string[] => recent,
  }
}

export type AtomicEditedFiles = ReturnType<typeof createAtomicEditedFiles>
