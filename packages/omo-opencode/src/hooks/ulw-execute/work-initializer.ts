import { addBoulderWork, createBoulderState, getPlanName, writeBoulderState } from "../../features/boulder-state"
import { buildAutoSelectedPlanContextInfoOnly } from "./context-info-formatters"
import { ensureNotepadScaffold } from "./notepad-scaffold"

export type DeclareBoulder = (planName: string, publish: (intentId?: string) => void) => void

export function createNewWorkOrInitialize(params: {
  readonly directory: string
  readonly declareWork?: DeclareBoulder
  readonly planPath: string
  readonly sessionId: string
  readonly activeAgent: string
  readonly worktreePath: string | undefined
}): void {
  const { directory, planPath, sessionId, activeAgent, worktreePath } = params
  const publish = (intentId?: string) => {
    const created = addBoulderWork(directory, {
      planPath,
      intentId,
      sessionId,
      agent: activeAgent,
      worktreePath,
    })

    if (!created) {
      const initializedState = createBoulderState(planPath, sessionId, activeAgent, worktreePath, intentId)
      writeBoulderState(directory, initializedState)
    }

    ensureNotepadScaffold({ directory, planName: getPlanName(planPath) })
  }
  if (params.declareWork) params.declareWork(getPlanName(planPath), publish)
  else publish()
}

export function buildAutoSelectedPlanContextWithStateInit(params: {
  readonly declareWork?: DeclareBoulder
  readonly planPath: string
  readonly sessionId: string
  readonly timestamp: string
  readonly activeAgent: string
  readonly worktreePath: string | undefined
  readonly worktreeBlock: string
  readonly directory: string
  readonly reason?: string
}): string {
  const { planPath, sessionId, timestamp, activeAgent, worktreePath, worktreeBlock, directory, reason } = params

  const publish = (intentId?: string) => {
    const newState = createBoulderState(planPath, sessionId, activeAgent, worktreePath, intentId)
    writeBoulderState(directory, newState)

    ensureNotepadScaffold({ directory, planName: getPlanName(planPath), timestamp })
  }
  if (params.declareWork) params.declareWork(getPlanName(planPath), publish)
  else publish()

  return buildAutoSelectedPlanContextInfoOnly({
    planPath,
    sessionId,
    timestamp,
    worktreeBlock,
    reason,
  })
}
