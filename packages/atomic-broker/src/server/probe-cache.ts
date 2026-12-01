import { stat, realpath } from "node:fs/promises"
import {
  AtomicError,
  probeAtomicTransport,
  type AtomicProbeBackend,
  type AtomicProbeSnapshot,
  type AtomicStatus,
  type AtomicVersion,
} from "@oh-my-opencode/atomic-core"
import { encodeError } from "../protocol/wire-error"

export function createProbeCache(
  input: AtomicProbeBackend & {
    repository: string
    executable: string
    platform: NodeJS.Platform
    onMismatch: () => void
    initialVersion?: AtomicVersion
    peekStatus?: (cwd: string) => AtomicStatus | undefined
    onStatus?: (cwd: string, status: AtomicStatus) => void
  },
  now = Date.now,
) {
  let seedVersion: AtomicVersion | undefined = input.initialVersion
  async function load(cwd: string, refresh: boolean) {
    const version = refresh ? undefined : seedVersion
    seedVersion = undefined
    const status = refresh ? undefined : input.peekStatus?.(cwd)
    try {
      const {
        client: _client,
        kind: _kind,
        currentView: _view,
        ...snapshot
      } = await probeAtomicTransport({
        ...input,
        cwd,
        version,
        status,
        onStatus: (freshStatus) => input.onStatus?.(cwd, freshStatus),
      })
      if ((await realpath(snapshot.repositoryRoot)) !== input.repository) {
        input.onMismatch()
        throw new AtomicError("ownership_mismatch", { operation: "probe", sideEffectsPossible: false })
      }
      return { kind: "ready" as const, snapshot: snapshot satisfies AtomicProbeSnapshot }
    } catch (e) {
      if (!(e instanceof AtomicError)) throw e
      return { kind: "unavailable" as const, error: encodeError(e) }
    }
  }
  let expires = 0,
    nextStat = 0,
    stamp: string | undefined,
    value: ReturnType<typeof load> | undefined
  return {
    invalidate() {
      seedVersion = undefined
      value = undefined
    },
    async read(cwd: string, refresh = false) {
      if (now() >= nextStat) {
        nextStat = now() + 5000
        const file = await stat(input.executable).catch((e: unknown) => {
          if (e instanceof Error && "code" in e && e.code === "ENOENT") return undefined
          throw e
        })
        const next = file ? `${file.ino}:${file.size}:${file.mtimeMs}` : "missing"
        if (stamp !== undefined && next !== stamp) {
          seedVersion = undefined
          value = undefined
        }
        stamp = next
      }
      if (refresh || !value || now() >= expires) {
        expires = Infinity
        const current = load(cwd, refresh)
        value = current
        try {
          const result = await current
          if (value === current) expires = now() + (result.kind === "ready" ? 60000 : 5000)
          return result
        } catch (e) {
          if (value === current) value = undefined
          throw e
        }
      }
      return value
    },
  }
}
