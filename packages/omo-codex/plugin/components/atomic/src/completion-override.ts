import { realpath } from "node:fs/promises"
import { homedir } from "node:os"
import * as z from "zod"
import {
  AtomicError,
  openAtomicWorkspaceCompletion,
  parseAtomicCompletionOverride,
} from "../../../../../atomic-core/src/index"
import type { ResolvedOmoAtomicPolicy } from "../../../../../omo-config-core/src/index"
import { scopeFor } from "./runtime"
import type { CodexBackendInvocation } from "./runtime-probe"
import { withSession } from "./runtime-state"

const completionOverrideJson = z.strictObject({
  intent: z.string().min(1).max(256),
  revision: z.string().regex(/^[0-9a-f]{64}$/),
})

export function parseCodexCompletionOverrideInput(raw: unknown): {
  readonly intent: string
  readonly revision: string
} {
  if (typeof raw === "string") {
    const parsed = parseAtomicCompletionOverride(raw)
    if (parsed !== undefined) return parsed
  }
  const object = completionOverrideJson.safeParse(raw)
  if (object.success) return object.data
  throw new AtomicError("invalid_input", {
    operation: "completion-override",
    sideEffectsPossible: false,
    message: "Expected an intent and 64-character hex blocker revision.",
  })
}

export async function approveCodexCompletionOverride(input: {
  readonly sessionId: string
  readonly intent: string
  readonly revision: string
  readonly policy: ResolvedOmoAtomicPolicy
  readonly backend: CodexBackendInvocation
  readonly cwd?: string
  readonly home?: string
}): Promise<{ readonly approved: boolean; readonly intent: string; readonly revision: string }> {
  if (!input.policy.authorized || !input.policy.settings.enabled) {
    throw new AtomicError("unauthorized", { operation: "completion-override", sideEffectsPossible: false })
  }
  const cwd = await realpath(input.cwd ?? process.cwd())
  return withSession(input.sessionId, async (store) => {
    const state = await store.read()
    if (!state || state.ended || state.intent !== input.intent) {
      throw new AtomicError("ownership_mismatch", {
        operation: "completion-override",
        sideEffectsPossible: false,
        message: "Atomic completion override refused: no matching active intent is bound to this session.",
      })
    }
    const { scope } = await scopeFor(cwd, input.policy, input.backend)
    if (scope.repository !== state.repository) {
      throw new AtomicError("ownership_mismatch", {
        operation: "completion-override",
        sideEffectsPossible: false,
        message: "Atomic completion override refused: session repository does not match current checkout.",
      })
    }
    const completion = await openAtomicWorkspaceCompletion({
      home: input.home ?? homedir(),
      repository: scope.repository,
    })
    const approved = await completion.approve(input.intent, input.revision, input.sessionId)
    return { approved, intent: input.intent, revision: input.revision }
  })
}
