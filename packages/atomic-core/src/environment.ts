import { AtomicError } from "./errors"

const ATOMIC_ENVIRONMENT_KEYS = [
  "HOME",
  "USERPROFILE",
  "PATH",
  "Path",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  "ATOMIC_DAEMON_SOCKET",
  "ATOMIC_DAEMON_BIN",
] as const
export function atomicEnvironment(source: Readonly<Record<string, string | undefined>>) {
  const result: Record<string, string> = {}
  for (const key of ATOMIC_ENVIRONMENT_KEYS) {
    const value = source[key]
    if (value !== undefined) result[key] = value
  }
  return result
}

/** OmO's Atomic state and locks live under the user's home, so an environment that names none cannot be served. */
export function atomicHome(environment: Readonly<Record<string, string | undefined>>): string {
  const home = environment.HOME ?? environment.USERPROFILE
  if (home === undefined) {
    throw new AtomicError("invalid_input", {
      operation: "environment",
      sideEffectsPossible: false,
      message: "The Atomic environment names no home directory (HOME or USERPROFILE).",
    })
  }
  return home
}
