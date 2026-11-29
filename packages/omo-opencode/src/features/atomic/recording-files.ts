import {
  AtomicError,
  type AtomicClient,
  type AtomicFileSnapshot,
  type AtomicRecordingSession,
  resolveAtomicEditedPaths,
} from "@oh-my-opencode/atomic-core"
import { log } from "../../shared/logger"

type ToolCall = { readonly id: string; readonly tool: string; readonly args: unknown }

function fingerprint(snapshot: AtomicFileSnapshot, path: string): string | undefined {
  return Object.hasOwn(snapshot.files, path) ? snapshot.files[path] : undefined
}

export function createOpenCodeRecordingFiles() {
  const pending = new Map<string, { readonly paths: readonly string[]; readonly before: AtomicFileSnapshot }>()
  const owned = new Map<string, string>()
  let view: string | undefined

  async function readSnapshot(client: AtomicClient, session: AtomicRecordingSession) {
    try {
      const snapshot = await client.openCodeFileSnapshot({
        cwd: session.cwd,
        sessionId: session.sessionId,
        signal: AbortSignal.timeout(session.timeoutMs),
      })
      if (view !== snapshot.view) {
        owned.clear()
        view = snapshot.view
      }
      return snapshot
    } catch (error) {
      log("[atomic] OpenCode file snapshot failed", {
        sessionId: session.sessionId,
        code: error instanceof AtomicError ? error.code : "unexpected_error",
      })
    }
  }

  function discard(id: string) {
    pending.delete(id)
  }

  return {
    async before(client: AtomicClient, session: AtomicRecordingSession, call: ToolCall) {
      if (!call.id) return
      const paths = resolveAtomicEditedPaths({ ...session, tool: call.tool, input: call.args })
      if (paths.length === 0) return
      const snapshot = await readSnapshot(client, session)
      if (snapshot === undefined) {
        for (const path of paths) owned.delete(path)
        return
      }
      pending.set(call.id, { paths, before: snapshot })
    },
    async after(client: AtomicClient, session: AtomicRecordingSession, id: string) {
      const edit = pending.get(id)
      if (edit === undefined) return
      discard(id)
      const after = await readSnapshot(client, session)
      for (const path of edit.paths) {
        const current = after?.view === edit.before.view ? fingerprint(after, path) : undefined
        if (current === undefined) owned.delete(path)
        else if (current !== fingerprint(edit.before, path)) owned.set(path, current)
        else if (owned.get(path) !== current) owned.delete(path)
      }
    },
    discard,
    manifest: () => Object.fromEntries(owned),
  }
}
