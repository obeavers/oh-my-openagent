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
