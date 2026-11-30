import { existsSync } from "node:fs"
import { join, posix } from "node:path"
import { fileURLToPath } from "node:url"
import { resolveAtomicRecordingOwner, type AtomicRecorderInventory } from "@oh-my-opencode/atomic-core"
import type { OmoAtomicRecordingSettings } from "@oh-my-opencode/omo-config-core"
import { getOpenCodeConfigDirs } from "../../shared/opencode-config-dir"

const PACKAGE = /^(?:npm:)?(?:@atomic(?:dotdev)?\/)?(?:atomic-opencode|opencode-atomic)(?:@[^/]+)?$/i
const INSTALL_FILE = /(?:^|[/\\])plugins[/\\]atomic-hooks\.ts$/i
const CANDIDATE = /(?:atomic[-_/]opencode|opencode[-_/]atomic|atomic-hooks)/i

function pathMatchesCandidate(path: string): boolean {
  const normalized = path.replace(/\\/g, "/")
  return CANDIDATE.test(posix.basename(normalized)) || CANDIDATE.test(posix.basename(posix.dirname(normalized)))
}

function fileUrlPath(entry: string): string | undefined {
  try {
    return fileURLToPath(entry)
  } catch {
    try {
      const parsed = new URL(entry)
      if (parsed.protocol !== "file:") return undefined
      return decodeURIComponent(parsed.pathname)
    } catch {
      return undefined
    }
  }
}

function candidate(entry: string): string | undefined {
  if (entry.startsWith("file:")) {
    const path = fileUrlPath(entry)
    if (path !== undefined) return pathMatchesCandidate(path) ? path : undefined
    return CANDIDATE.test(entry) ? entry : undefined
  }
  if ((entry.includes("/") || entry.includes("\\")) && !/^(@|npm:@)/.test(entry)) {
    return pathMatchesCandidate(entry) ? entry : undefined
  }
  return CANDIDATE.test(entry) ? entry : undefined
}

export function findInstalledOpenCodeRecorder(cwd: string): readonly string[] {
  return [...getOpenCodeConfigDirs({ binary: "opencode" }), join(cwd, ".opencode")]
    .map((dir) => join(dir, "plugins", "atomic-hooks.ts"))
    .filter(existsSync)
}

export function openCodeRecordingOwner(options: {
  readonly preference: OmoAtomicRecordingSettings["owner"]
  readonly registered: readonly unknown[] | undefined
  readonly installed: readonly string[]
  readonly installedFiles: readonly string[]
}) {
  const { preference, registered, installed, installedFiles } = options
  let inventory: AtomicRecorderInventory = "ambiguous"
  if (registered !== undefined) {
    const candidates = new Set<string>()
    for (const item of registered) {
      const entry = Array.isArray(item) ? item[0] : item
      const matched = typeof entry === "string" ? candidate(entry) : undefined
      if (matched !== undefined) candidates.add(matched)
    }
    for (const path of installedFiles) candidates.add(path)
    const [only] = candidates
    if (only === undefined && !installed.includes("opencode")) inventory = "none"
    if (
      candidates.size === 1 &&
      only !== undefined &&
      installed.includes("opencode") &&
      (PACKAGE.test(only) || INSTALL_FILE.test(only))
    )
      inventory = "one"
  }
  return resolveAtomicRecordingOwner(preference, inventory)
}
