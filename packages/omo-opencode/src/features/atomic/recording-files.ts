import {
  AtomicError,
  type AtomicClient,
  type AtomicFileSnapshot,
  type AtomicRecordingSession,
  atomicEditPaths,
  atomicOperationMutates,
} from "@oh-my-opencode/atomic-core"
import { log } from "../../shared/logger"

type ToolCall = { readonly id: string; readonly tool: string; readonly args: unknown }

const READ_ONLY_TOOLS = new Set([
  "read",
  "glob",
  "grep",
  "list",
  "webfetch",
  "websearch",
  "todoread",
  "get_goal",
  "team_status",
  "team_list",
  "team_task_list",
  "team_task_get",
  "session_list",
  "session_read",
  "session_search",
  "session_info",
  "background_output",
  "atomic_vcs",
  "atomic_query",
  "atomic_why",
  "atomic_session",
  "atomic_context",
  "lsp_diagnostics",
  "lsp_goto_definition",
  "lsp_find_references",
  "lsp_symbols",
  "lsp_status",
  "look_at",
])

function isReadOnlyToolCall(call: ToolCall): boolean {
  const name = call.tool.toLowerCase()
  if (READ_ONLY_TOOLS.has(name)) return true
  if (name === "atomic_op") return !atomicOperationMutates("atomic_op", call.args)
  return false
}

function fingerprint(snapshot: AtomicFileSnapshot, path: string): string | undefined {
  return Object.hasOwn(snapshot.files, path) ? snapshot.files[path] : undefined
}

export function createOpenCodeRecordingFiles() {
  const pending = new Map<string, { readonly paths: readonly string[]; readonly before: AtomicFileSnapshot }>()
  const owned = new Map<string, string>()
  const inflight = new Set<Promise<unknown>>()
  let view: string | undefined
  let fallbackToTree = false

  function track<T>(promise: Promise<T>): Promise<T> {
    inflight.add(promise)
    void promise.finally(() => inflight.delete(promise))
    return promise
  }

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
    before(client: AtomicClient, session: AtomicRecordingSession, call: ToolCall) {
      return track(
        (async () => {
          if (!call.id) return
          const paths = atomicEditPaths({ ...session, tool: call.tool, input: call.args })
          if (paths.length === 0) {
            if (!isReadOnlyToolCall(call)) fallbackToTree = true
            return
          }
          const snapshot = await readSnapshot(client, session)
          if (snapshot === undefined) {
            fallbackToTree = true
            return
          }
          pending.set(call.id, { paths, before: snapshot })
        })(),
      )
    },
    after(client: AtomicClient, session: AtomicRecordingSession, id: string) {
      return track(
        (async () => {
          const edit = pending.get(id)
          if (edit === undefined) return
          discard(id)
          const after = await readSnapshot(client, session)
          if (after === undefined) {
            fallbackToTree = true
            return
          }
          for (const path of edit.paths) {
            const current = after.view === edit.before.view ? fingerprint(after, path) : undefined
            if (current === undefined) {
              if (after.view === edit.before.view && fingerprint(edit.before, path) !== undefined) {
                fallbackToTree = true
              }
              owned.delete(path)
            } else if (current !== fingerprint(edit.before, path)) {
              owned.set(path, current)
            } else if (owned.get(path) !== current) {
              owned.delete(path)
            }
          }
        })(),
      )
    },
    discard,
    async flushPending() {
      while (inflight.size > 0) {
        await Promise.allSettled([...inflight])
      }
    },
    manifest: () => (fallbackToTree ? undefined : Object.fromEntries(owned)),
  }
}
