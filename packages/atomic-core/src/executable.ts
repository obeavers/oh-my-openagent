import { constants } from "node:fs"
import { access, realpath, stat } from "node:fs/promises"
import { dirname, isAbsolute, join, relative } from "node:path"

import { REPOSITORY_MARKERS } from "./repository-locator"

export type AtomicExecutableSearch = {
  readonly binaryPath: string | undefined
  readonly pathValue: string | undefined
  readonly cwd: string
  readonly platform: NodeJS.Platform
  /** Executable to look for on PATH; `atomic` unless a sibling program such as `atomicd` is wanted. */
  readonly name?: string
}

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false
    await access(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

async function canonicalPath(path: string): Promise<string | undefined> {
  try {
    return await realpath(path)
  } catch {
    return undefined
  }
}

async function findRepositoryRoot(start: string): Promise<string> {
  let directory = start
  for (;;) {
    for (const marker of REPOSITORY_MARKERS) {
      if ((await canonicalPath(join(directory, marker))) !== undefined) return directory
    }
    const parent = dirname(directory)
    if (parent === directory) return start
    directory = parent
  }
}

function isWithin(root: string, candidate: string): boolean {
  const offset = relative(root, candidate)
  return offset === "" || (!offset.startsWith("..") && !isAbsolute(offset))
}

/**
 * The configured binary_path wins. Otherwise PATH is searched, skipping empty and relative segments and every
 * directory inside the working directory or its repository, so a repository cannot plant the executable omo runs.
 */
export function resolveAtomicExecutable(search: AtomicExecutableSearch): Promise<string | undefined> {
  return resolveExecutable(search, "atomic")
}

export function resolveGitBridgeExecutable(search: Omit<AtomicExecutableSearch, "binaryPath">) {
  return resolveExecutable({ ...search, binaryPath: undefined }, "git")
}

function splitPath(pathValue: string, platform: NodeJS.Platform): string[] {
  if (platform === "win32") return pathValue.split(";")
  if (process.platform !== "win32") return pathValue.split(":")
  const segments: string[] = []
  let start = 0
  for (let i = 0; i < pathValue.length; i += 1) {
    if (pathValue[i] !== ":") continue
    const isDriveColon =
      i === start + 1 &&
      /[A-Za-z]/.test(pathValue[start] ?? "") &&
      (pathValue[i + 1] === "\\" || pathValue[i + 1] === "/")
    if (isDriveColon) continue
    segments.push(pathValue.slice(start, i))
    start = i + 1
  }
  segments.push(pathValue.slice(start))
  return segments
}

async function resolveExecutable(search: AtomicExecutableSearch, command: "atomic" | "git") {
  if (search.binaryPath !== undefined) {
    return (await isExecutableFile(search.binaryPath)) ? search.binaryPath : undefined
  }

  const cwd = (await canonicalPath(search.cwd)) ?? search.cwd
  const repositoryRoot = await findRepositoryRoot(cwd)
  const untrusted = (path: string): boolean => isWithin(repositoryRoot, path) || isWithin(cwd, path)
  const name = command === "atomic" ? (search.name ?? "atomic") : command
  const fileName = search.platform === "win32" ? `${name}.exe` : name

  for (const segment of splitPath(search.pathValue ?? "", search.platform)) {
    if (segment.length === 0 || !isAbsolute(segment)) continue
    const directory = await canonicalPath(segment)
    if (directory === undefined || untrusted(directory)) continue
    const candidate = join(directory, fileName)
    const target = await canonicalPath(candidate)
    if (target === undefined || untrusted(target)) continue
    if (await isExecutableFile(candidate)) return candidate
  }
  return undefined
}
