import { join } from "node:path"
import * as z from "zod"
import type { AtomicClient } from "./client"
import { workspaceCommands } from "./client-workspace"
import { directory, workspaceError } from "./workspace-paths"
import { loadRunView } from "./run-view"
import { readWorkspaceFile, type WorkspaceStore } from "./workspace-store"
const document = z.object({
  "@id": z.string().regex(/^urn:atomic:intent:[0-9A-Z]{26}$/i),
  humanKey: z.string(),
  view: z.string(),
  status: z.literal("in_progress"),
  hasTask: z.array(z.object({ touchesFile: z.array(z.string()).optional() })),
})
// Atomic 0.22.1 reads a double-quoted directive value verbatim and has no escape sequence.
const quotable = (path: string) => !/["\\{}\p{Cc}]/u.test(path)
export async function updateRunLead(client: AtomicClient, store: WorkspaceStore, id: string) {
  const { run } = await loadRunView(client, store, id),
    cwd = store.roots.repository
  const fail = () =>
    workspaceError(
      "operation_indeterminate",
      "lead file references",
      "Lead intent or checkout does not match the integrated run.",
    )
  const read = async () => {
    const intent = document.parse(await client.intentShow({ cwd, id: run.intent }))
    if (intent.view !== run.lead || intent.humanKey !== run.intent) throw fail()
    return intent
  }
  const paths = run.files.map(([p]) => p),
    intent = await read(),
    existing = new Set(intent.hasTask.flatMap((t) => t.touchesFile ?? []))
  const missing = paths.filter((p) => !existing.has(p))
  if (!missing.length) {
    const listing = await client.viewList({ cwd })
    if (listing.current_view !== run.lead || listing.repository_root !== cwd) throw fail()
    return
  }
  const status = await client.status({ cwd })
  if (status.view !== run.lead || status.repository_root !== cwd) throw fail()
  if (!status.clean || status.entries.length || !missing.every(quotable)) throw fail()
  const dir = join(cwd, ".vault", "intents", intent["@id"].slice("urn:atomic:intent:".length))
  if (!(await directory(dir))) throw fail()
  const raw = await readWorkspaceFile(join(dir, "intent.md"))
  const header = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(raw)
  if (!header) throw fail()
  const eol = raw.includes("\r\n") ? "\r\n" : "\n"
  const body = raw.slice(header[0].length),
    task = /^:::task\{[^\r\n]*\}[^\r\n]*\r?\n[\s\S]*?(?=^:::[ \t]*\r?$)/m
  if (!task.test(body)) throw fail()
  const updated = body.replace(task, (part) => part + missing.map((p) => `::file-ref{path="${p}"}${eol}`).join(""))
  await client[workspaceCommands].updateRunRefs({ cwd, id: run.intent, body: updated })
  const refs = new Set((await read()).hasTask.flatMap((t) => t.touchesFile ?? []))
  if (!paths.every((p) => refs.has(p))) throw fail()
}
