import {
  inspectGitAtomicAdoption,
  type AtomicClient,
  type GitAtomicAdoptionReport,
} from "../../../../../atomic-core/src/index"
import { codexAtomicEnvironment } from "./runtime-probe"

export async function inspectCodexAtomicAdoption(
  cwd: string,
  status: Awaited<ReturnType<AtomicClient["status"]>>,
): Promise<GitAtomicAdoptionReport | undefined> {
  return inspectGitAtomicAdoption({
    cwd,
    untrackedPaths: new Set(status.entries.filter((entry) => entry.status === "untracked").map((entry) => entry.path)),
    environment: codexAtomicEnvironment(),
  })
}
