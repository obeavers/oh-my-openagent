import * as z from "zod"

import type { AtomicClient } from "./client"
import type { AtomicCallOptions } from "./client-runner"
import { ATOMIC_INTENT_KINDS } from "./contracts/vault"
import { AtomicError } from "./errors"

export const ATOMIC_INTENT_REF_EDGES = [
  "depends",
  "blockedBy",
  "remediates",
  "reviews",
  "declaresImplementation",
] as const
export type AtomicIntentRefEdge = (typeof ATOMIC_INTENT_REF_EDGES)[number]

const directiveText = z
  .string()
  .trim()
  .min(1)
  .max(4000)
  .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u)
  .refine((value) => !/^(?:::|`{3}|~{3}|<!--)/.test(value))
const directiveUrn = z
  .string()
  .max(512)
  .regex(/^urn:[a-zA-Z0-9:._%+~/-]+$/)
export const reviewTarget = directiveUrn.regex(/^urn:atomic:intent:[0-9A-HJKMNP-TV-Z]{26}$/)
const repositoryPath = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\s\\{}"'\p{Cc}\p{Zl}\p{Zp}]+$/u)
  .refine((path) => !path.startsWith("/") && !path.startsWith("-") && !path.split("/").includes(".."))

export const atomicIntentAuthorInput = z
  .strictObject({
    operation: z.literal("author"),
    title: directiveText,
    kind: z.enum(ATOMIC_INTENT_KINDS).default("feature"),
    why: directiveText,
    criteria: z.array(directiveText).max(64),
    tasks: z
      .array(
        z.strictObject({
          text: directiveText,
          criteria: z.array(z.number().int().positive()).max(64).default([]),
          files: z.array(repositoryPath).max(64).default([]),
        }),
      )
      .max(64),
    refs: z
      .array(z.strictObject({ to: directiveUrn, edge: z.enum(ATOMIC_INTENT_REF_EDGES) }))
      .max(64)
      .default([]),
    informed_by: z.array(directiveUrn).max(64).default([]),
  })
  .superRefine((draft, ctx) => {
    draft.tasks.forEach((task, index) => {
      if (task.criteria.some((criterion) => criterion > draft.criteria.length)) {
        ctx.addIssue({ code: "custom", path: ["tasks", index, "criteria"], message: "Unknown criterion index" })
      }
    })
  })

type IntentDraft = z.infer<typeof atomicIntentAuthorInput>

function renderIntentBody(draft: IntentDraft, uid: string): string {
  return (
    [
      `:::why\n${draft.why}\n:::`,
      ...draft.criteria.map(
        (criterion, index) => `:::acceptance-criterion{#${uid}-ac-${index + 1} status=unmet}\n${criterion}\n:::`,
      ),
      ...draft.tasks.map((task, index) => {
        const criteria = task.criteria.map((criterion) => `${uid}-ac-${criterion}`).join(",")
        const attributes = criteria === "" ? "" : ` criteria=${criteria}`
        const files = task.files.map((file) => `::file-ref{path=${file}}`)
        return [`:::task{#${uid}-${index + 1} status=open${attributes}}`, task.text, ...files, ":::"].join("\n")
      }),
      ...draft.refs.map(({ edge, to }) => `:::ref{to=${to} edge=${edge}}\n:::`),
    ].join("\n\n") + "\n"
  )
}

export async function authorAtomicIntent(client: AtomicClient, call: AtomicCallOptions, draft: IntentDraft) {
  const intent = await client.intentNew({ ...call, title: draft.title, kind: draft.kind })
  const target = { ...call, id: intent.id }
  try {
    const document = await client.intentShow(target)
    const urn = reviewTarget.safeParse(document["@id"])
    if (!urn.success) {
      throw new AtomicError("invalid_response", {
        operation: "intent show",
        sideEffectsPossible: false,
        message: "Atomic did not return a canonical intent URN.",
      })
    }
    await client.intentUpdateBody({
      ...target,
      body: renderIntentBody(draft, urn.data.slice("urn:atomic:intent:".length)),
      informedBy: draft.informed_by,
    })
  } catch (error) {
    if (typeof client.intentDelete === "function") {
      try {
        await client.intentDelete({ ...call, id: intent.id, force: true })
        if (!(error instanceof AtomicError)) throw error
        throw new AtomicError(error.code, {
          operation: error.operation,
          sideEffectsPossible: false,
          message: error.message,
          diagnostic: error.diagnostic,
        })
      } catch (rollbackError) {
        if (rollbackError === error || (rollbackError instanceof AtomicError && !rollbackError.sideEffectsPossible)) {
          throw rollbackError
        }
        if (!(error instanceof AtomicError)) throw error
        const rollbackDetail = rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
        throw new AtomicError(error.code, {
          operation: error.operation,
          sideEffectsPossible: true,
          message: `Intent ${intent.id} was orphaned after rollback failed (${rollbackDetail}). ${error.message}`,
          diagnostic: error.diagnostic,
        })
      }
    }
    if (!(error instanceof AtomicError)) throw error
    throw new AtomicError(error.code, {
      operation: error.operation,
      sideEffectsPossible: true,
      message: `Intent ${intent.id} was created. ${error.message}`,
      diagnostic: error.diagnostic,
    })
  }
  try {
    return { intent, validation: await client.intentValidate(target) }
  } catch (error) {
    if (!(error instanceof AtomicError)) throw error
    throw new AtomicError(error.code, {
      operation: error.operation,
      sideEffectsPossible: true,
      message: `Intent ${intent.id} was created. ${error.message}`,
      diagnostic: error.diagnostic,
    })
  }
}
