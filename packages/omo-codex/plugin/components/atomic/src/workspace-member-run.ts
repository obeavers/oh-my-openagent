import {
  AtomicError,
  configuredSandboxHandoff,
  type AtomicWorkspaceDescriptor,
  type AtomicWorkspaceService,
} from "../../../../../atomic-core/src/index"
import type { OmoAtomicSettings } from "../../../../../omo-config-core/src/index"
import { capability, type startManagedCodex } from "./managed-codex"
import { createLaunchReceipt } from "./managed-recording"

type ManagedCodex = ReturnType<typeof startManagedCodex>

export async function runManagedMember(input: {
  readonly service: Pick<AtomicWorkspaceService, "prepare" | "setChild" | "stop">
  readonly isolation: OmoAtomicSettings["isolation"]
  readonly owner: { readonly team: string; readonly member: string; readonly session: string }
  readonly repository: string
  readonly view: string
  readonly runId?: string
  readonly recorderSessionId?: string
  readonly intent: string
  readonly prompt: string
  readonly nonce: string
  readonly allocated: (descriptor: AtomicWorkspaceDescriptor) => Promise<void>
  readonly start: (cwd: string) => ManagedCodex
}) {
  const { service, owner, repository, nonce } = input
  const { descriptor, cwd: sandbox } = await service.prepare({
    cwd: repository,
    ...(input.runId !== undefined
      ? { runId: input.runId, recorderSessionId: input.recorderSessionId }
      : { sourceView: input.view, targetView: input.view }),
    sessionId: owner.session,
    executor: "codex",
    workItem: input.intent,
    leaseSeconds: input.isolation.lease_seconds,
    handoff: configuredSandboxHandoff(input.isolation),
  })
  try {
    await input.allocated(descriptor)
    const codex = input.start(sandbox)
    let thread: string | undefined
    let turn: string | undefined
    try {
      await codex.initialize()
      if (!codex.pid) throw capability("The Codex app-server did not start.")
      await service.setChild(descriptor.workspace_id, { kind: "process", pid: codex.pid })
      thread = await codex.open(sandbox)
      await createLaunchReceipt({
        team: owner.team,
        member: owner.member,
        workspace: descriptor.workspace_id,
        nonce,
        cwd: sandbox,
        repository,
        session: thread,
      })
      turn = await codex.turn(thread, `${input.prompt}\n\nYour assigned working directory is ${sandbox}.`)
    } finally {
      await codex.close()
    }
    if (!thread || !turn) throw capability("The member did not report a completed turn.")
    return { descriptor, thread, turn, events: codex.events }
  } catch (error) {
    // The member never settled, so end its lifecycle now instead of leaving it active until the lease expires.
    await service
      .stop(descriptor.workspace_id, async () => undefined)
      .catch((stopError: unknown) => {
        const code = stopError instanceof AtomicError ? stopError.code : "unexpected_error"
        process.stderr.write(`[atomic] Workspace ${descriptor.workspace_id} was retained after a failed run: ${code}\n`)
      })
    throw error
  }
}
