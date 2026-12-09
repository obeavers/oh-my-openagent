export type AtomicVersion = {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly text: string
}

export type AtomicCompatibility = "supported" | "degraded" | "unsupported"

export function atomicVersionFamily(version: AtomicVersion): string {
  return `${version.major}.${version.minor}`
}

const VERSION_OUTPUT = /^atomic (\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?\r?\n?$/

export function parseAtomicVersion(stdout: string): AtomicVersion | undefined {
  const match = VERSION_OUTPUT.exec(stdout)
  if (match === null) return undefined
  const [, major, minor, patch] = match
  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    text: stdout.trim().slice("atomic ".length),
  }
}

/**
 * 0.22.1+ and 0.23.x releases have pinned contracts. Newer families (0.24+) use capability
 * admission and validated output; releases older than 0.22.1 are refused outright.
 */
export function classifyAtomicVersion(version: AtomicVersion): AtomicCompatibility {
  if (version.major === 0 && version.minor === 22) return version.patch >= 1 ? "supported" : "unsupported"
  if (version.major === 0 && version.minor === 23) return "supported"
  if (version.major === 0 && version.minor < 22) return "unsupported"
  return "degraded"
}
