import { spawnAtomicProcess, type AtomicClient } from "../../../../../atomic-core/src/index"
import { codexAtomicEnvironment } from "./runtime-probe"

async function gitFiles(cwd: string, args: readonly string[]): Promise<Set<string> | undefined> {
  const result = await spawnAtomicProcess({
    executable: "git",
    args: ["ls-files", "-z", ...args],
    cwd,
    environment: codexAtomicEnvironment(),
    timeoutMs: 2000,
    outputLimitBytes: 2 * 1024 * 1024,
  })
  return result.kind === "exited" && result.exitCode === 0
    ? new Set(result.stdout.split("\0").filter(Boolean))
    : undefined
}

export async function inspectCodexAtomicAdoption(cwd: string, status: Awaited<ReturnType<AtomicClient["status"]>>) {
  const paths = [".atomic/", ".vault/", ".atomicignore"]
  const [tracked, unignored] = await Promise.all([
    gitFiles(cwd, ["--cached"]),
    gitFiles(cwd, ["--others", "--exclude-standard", "--", ...paths]),
  ])
  if (!tracked || !unignored) return undefined
  return {
    unrecordedCount: status.entries.filter((entry) => entry.status === "untracked" && tracked.has(entry.path)).length,
    exposedMetadata: paths.filter((path) =>
      path.endsWith("/") ? [...unignored].some((entry) => entry.startsWith(path)) : unignored.has(path),
    ),
  }
}
