import { spawnAtomicProcess, type AtomicSpawn } from "./process"

export type GitAtomicAdoptionReport = {
  /** Number of Git-tracked files that Atomic still reports as untracked. */
  readonly unrecordedCount: number
  /** Repository-local Atomic metadata directories visible (untracked and unignored) to Git. */
  readonly exposedMetadata: readonly string[]
}

export type InspectGitAtomicAdoptionOptions = {
  readonly cwd: string
  readonly untrackedPaths: ReadonlySet<string>
  readonly environment: Readonly<Record<string, string>>
  readonly spawn?: AtomicSpawn
  readonly timeoutMs?: number
}

/**
 * Only `.atomic/` and `.vault/` are internal metadata directories that should stay ignored in Git.
 * `.atomicignore` is intentionally shareable/committable across collaborators (Atomic PR #339) and
 * must not be flagged as exposed metadata.
 */
const ATOMIC_INTERNAL_METADATA_DIRS = [".atomic/", ".vault/"] as const

async function runGitLsFiles(
  cwd: string,
  args: readonly string[],
  environment: Readonly<Record<string, string>>,
  spawn: AtomicSpawn,
  timeoutMs: number,
): Promise<Set<string> | undefined> {
  const outcome = await spawn({
    executable: "git",
    args: ["ls-files", "-z", ...args],
    cwd,
    environment,
    timeoutMs,
    outputLimitBytes: 8 * 1024 * 1024,
  })
  if (outcome.kind !== "exited" || outcome.exitCode !== 0) return undefined
  return new Set(outcome.stdout.split("\0").filter(Boolean))
}

/**
 * Compares Git's tracked files and unignored metadata directories against Atomic's untracked set.
 * Returns `undefined` when Git is unavailable or `cwd` is not inside a Git working tree.
 */
export async function inspectGitAtomicAdoption(
  options: InspectGitAtomicAdoptionOptions,
): Promise<GitAtomicAdoptionReport | undefined> {
  const spawn = options.spawn ?? spawnAtomicProcess
  const timeoutMs = options.timeoutMs ?? 2000
  const [tracked, unignored] = await Promise.all([
    runGitLsFiles(options.cwd, ["--cached"], options.environment, spawn, timeoutMs),
    runGitLsFiles(
      options.cwd,
      ["--others", "--exclude-standard", "--directory", "--", ".atomic", ".vault"],
      options.environment,
      spawn,
      timeoutMs,
    ),
  ])
  if (tracked === undefined || unignored === undefined) return undefined

  let unrecordedCount = 0
  for (const path of tracked) {
    if (options.untrackedPaths.has(path)) unrecordedCount += 1
  }

  const exposedMetadata = ATOMIC_INTERNAL_METADATA_DIRS.filter((dir) => {
    const bare = dir.slice(0, -1)
    for (const entry of unignored) {
      if (entry === bare || entry === dir || entry.startsWith(dir)) return true
    }
    return false
  })

  return { unrecordedCount, exposedMetadata }
}
