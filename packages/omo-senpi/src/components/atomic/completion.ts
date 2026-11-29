import {
  atomicCompletionOverrideCommand,
  parseAtomicCompletionOverride,
  summarizeAtomicCompletion,
  type AtomicClient,
  type AtomicWorkspaceService,
} from "@oh-my-opencode/atomic-core"
import type { SenpiExtensionAPI } from "../../extension/types"
import { fields } from "./recording"
import { readAtomicSession } from "./session"

type CompletionOptions = {
  readonly cwd: string
  readonly completion: () => Promise<AtomicWorkspaceService["completion"]>
  readonly client: AtomicClient
  readonly repository: string
}

export function registerSenpiCompletion(pi: SenpiExtensionAPI, opts: CompletionOptions): void {
  const { cwd, client, repository, completion } = opts
  let epoch = 0

  async function refresh(host: unknown): Promise<void> {
    const token = ++epoch
    const { ui } = fields(host)
    const { setStatus } = fields(ui)
    if (typeof setStatus !== "function") return
    const session = readAtomicSession(host)
    const intent = session?.cwd === cwd ? session.assignedIntent() : undefined
    const publish = (value?: string) => {
      if (token === epoch) Reflect.apply(setStatus, ui, ["atomic", value])
    }
    if (intent === undefined) {
      publish()
      return
    }
    try {
      const [status, intents] = await Promise.all([
        completion().then((store) => store.inspect(intent)),
        client.intentList({ cwd: repository }),
      ])
      const summary = summarizeAtomicCompletion(status, intents.find((item) => item.id === intent)?.status)
      publish(
        `Atomic ${intent} ${summary.status} | retained ${summary.retained} uncertain ${summary.indeterminate}` +
          (summary.overridden ? " | override recorded" : "") +
          (summary.blocker ? ` | ${summary.blocker}` : "") +
          (summary.reviewAction ? ` | ${summary.reviewAction}` : "") +
          (summary.overrideCommand && !summary.overridden ? ` | completion override: ${summary.overrideCommand}` : ""),
      )
    } catch (error) {
      if (!(error instanceof Error)) throw error
      publish(`Atomic ${intent} | workspace status unavailable`)
    }
  }

  pi.registerCommand(atomicCompletionOverrideCommand, {
    description: "Approve completion without settling the named Atomic workspaces",
    argumentHint: "<intent> <blocker-revision>",
    async handler(args: string, host: unknown): Promise<string> {
      const approval = parseAtomicCompletionOverride(args)
      const session = readAtomicSession(host)
      if (!approval || session?.cwd !== cwd || session.assignedIntent() !== approval.intent) {
        return "Atomic completion override refused: no matching intent bound to this session."
      }
      const ok = await (await completion()).approve(approval.intent, approval.revision, session.id)
      await refresh(host)
      return ok
        ? `Completion override recorded for ${approval.intent}; no workspace was modified.`
        : "Atomic completion override refused: blockers changed or cleared. Retry completion to refresh the request."
    },
  })
  pi.on("session_start", (_event, host) => refresh(host))
  pi.on("agent_end", (_event, host) => refresh(host))
  pi.on("session_before_switch", (_event, host) => {
    epoch++
    const { ui } = fields(host)
    const { setStatus } = fields(ui)
    if (typeof setStatus === "function") Reflect.apply(setStatus, ui, ["atomic", undefined])
  })
}
