import type { OpencodeClient } from "./types"
import type { createAtomicTaskAdmission } from "../../features/atomic/task-workspace"
import type { DelegatedModelConfig } from "../../shared/model-resolution-types"
import { QUESTION_DENIED_SESSION_PERMISSION } from "../../shared/question-denied-session-permission"

export async function createSyncSession(
  client: OpencodeClient,
  input: {
    parentSessionID: string
    agentToUse: string
    description: string
    defaultDirectory: string
    atomic?: { admit: ReturnType<typeof createAtomicTaskAdmission>; isolated?: boolean; prompt: string }
    category?: string
    categoryModel?: DelegatedModelConfig
  },
): Promise<
  | { ok: true; sessionID: string; parentDirectory: string; workspaceId?: string; discard?: () => Promise<void> }
  | { ok: false; error: string }
> {
  const parentSession = await client.session.get({ path: { id: input.parentSessionID } }).catch(() => null)
  const parentCwd = parentSession?.data?.directory ?? input.defaultDirectory
  const child = await input.atomic?.admit({
    cwd: parentCwd,
    parent: input.parentSessionID,
    agent: input.agentToUse,
    isolated: input.atomic.isolated,
    title: input.description,
  })
  const workspace = child?.kind === "workspace" ? child : undefined
  const parentDirectory = workspace?.cwd ?? parentCwd
  try {
    const created = await createChildSession(client, input, parentDirectory)
    if (!created.ok) {
      await workspace?.discard()
      return created
    }
    if (workspace && input.atomic) await workspace.attach(created.sessionID, input.atomic.prompt)
    return {
      ...created,
      parentDirectory,
      ...(workspace && { workspaceId: workspace.workspaceId, discard: workspace.discard }),
    }
  } catch (error) {
    await workspace?.discard()
    throw error
  }
}

async function createChildSession(
  client: OpencodeClient,
  input: Parameters<typeof createSyncSession>[1],
  parentDirectory: string,
): Promise<{ ok: true; sessionID: string } | { ok: false; error: string }> {
  const createResult = await client.session.create({
    body: {
      parentID: input.parentSessionID,
      title: `${input.category ? `[${input.category}] ` : ""}${input.description} (@${input.agentToUse} subagent)`,
      permission: QUESTION_DENIED_SESSION_PERMISSION,
      ...(input.categoryModel
        ? {
            model: {
              id: input.categoryModel.modelID,
              providerID: input.categoryModel.providerID,
              ...(input.categoryModel.variant ? { variant: input.categoryModel.variant } : {}),
            },
          }
        : {}),
    } as Record<string, unknown>,
    query: {
      directory: parentDirectory,
    },
  })

  if (createResult.error !== undefined) {
    return { ok: false, error: `Failed to create session: ${createResult.error}` }
  }
  if (createResult.data === undefined) {
    return { ok: false, error: "Failed to create session: missing session data" }
  }
  return { ok: true, sessionID: createResult.data.id }
}
