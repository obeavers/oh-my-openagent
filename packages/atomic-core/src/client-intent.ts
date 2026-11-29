import { z } from "zod"
import {
  type AtomicConformance,
  type AtomicIntentDocument,
  type AtomicIntentKind,
  type AtomicIntentStatus,
  type AtomicIntentSummary,
  parseJsonContract,
} from "./contracts"
import { createHash } from "node:crypto"
import type { AtomicContracts } from "./contracts/families"
import { ATOMIC_VAULT_MUTATION_TIMEOUT_MS, type AtomicCallOptions, type AtomicRunner } from "./client-runner"
import { runConformance } from "./client-vault"
import { AtomicError } from "./errors"

const IntentGraphSchema = z.object({
  schema_version: z.literal(1),
  root: z.string(),
  nodes: z.array(
    z.object({
      id: z.string(),
      types: z.array(z.string()),
      label: z.string(),
      metadata: z
        .object({
          turn_number: z.number().int().nonnegative().optional(),
          created_at: z.string().optional(),
        })
        .optional(),
    }),
  ),
  edges: z.array(z.object({ from_id: z.string(), to_id: z.string(), kind: z.string() })),
})

type IntentGraph = z.infer<typeof IntentGraphSchema>

/** 0.22.1 intent show omits the revision; hash its canonical JSON-LD response in that case. */
export function atomicIntentRevision(intent: AtomicIntentDocument): string {
  return intent.revision_hash ?? createHash("sha256").update(JSON.stringify(intent)).digest("hex")
}

export function atomicParentIntentId(intent: AtomicIntentDocument): string | undefined {
  const prefix = "urn:atomic:intent:"
  const reference =
    intent.dependsOn?.find(({ edge }) => edge === "reviews" || edge === "remediates")?.to ?? intent.motivatedBy
  // 0.22.1 emits an intent URN in JSON-LD but intent show takes the key or ULID without the URN prefix.
  return reference?.startsWith(prefix) ? reference.slice(prefix.length) || undefined : undefined
}

/** `--session-id` is accepted only together with `in_progress` and must name a session Atomic already knows. */
export type AtomicIntentStatusChange =
  | { readonly id: string; readonly status: "in_progress"; readonly sessionId?: undefined; readonly turn?: never }
  | { readonly id: string; readonly status: "in_progress"; readonly sessionId: string; readonly turn?: number }
  | {
      readonly id: string
      readonly status: Exclude<AtomicIntentStatus, "in_progress">
      readonly sessionId?: never
      readonly turn?: never
    }

export type AtomicIntentOperations = {
  startIntentGoal(call: AtomicCallOptions & { readonly id: string; readonly sessionId: string }): Promise<void>
  activeIntentTurn(call: AtomicCallOptions & { readonly sessionId: string }): Promise<number>
  intentList(call: AtomicCallOptions): Promise<readonly AtomicIntentSummary[]>
  intentShow(call: AtomicCallOptions & { readonly id: string }): Promise<AtomicIntentDocument>
  intentGraph(call: AtomicCallOptions & { readonly id: string }): Promise<IntentGraph>
  intentNew(
    call: AtomicCallOptions & { readonly title: string } & (
        | { readonly kind?: AtomicIntentKind; readonly review?: never }
        | { readonly kind?: never; readonly review: string }
      ),
  ): Promise<AtomicIntentSummary>
  intentValidate(call: AtomicCallOptions & { readonly id: string }): Promise<AtomicConformance>
  reviewerIdentity(call: AtomicCallOptions & { readonly reviewer: string }): Promise<{ id: string; name: string }>
  intentUpdateBody(
    call: AtomicCallOptions & { readonly id: string; readonly body: string; readonly informedBy: readonly string[] },
  ): Promise<void>
  intentAttest(call: AtomicCallOptions & { readonly id: string }): Promise<AtomicConformance>
  intentUpdateStatus(call: AtomicCallOptions & AtomicIntentStatusChange): Promise<AtomicIntentSummary>
}

function indeterminate(operation: string, message: string): AtomicError {
  return new AtomicError("operation_indeterminate", { operation, sideEffectsPossible: true, message })
}

export function createIntentOperations(run: AtomicRunner, contracts: AtomicContracts): AtomicIntentOperations {
  const intentList = async (call: AtomicCallOptions): Promise<readonly AtomicIntentSummary[]> => {
    const stdout = await run({ operation: "intent list", args: ["intent", "list", "--json"], mutation: false }, call)
    return parseJsonContract(contracts.intents, stdout, { operation: "intent list", sideEffectsPossible: false })
  }

  return {
    intentList,
    async startIntentGoal(call) {
      await run(
        {
          operation: "vault goal start",
          args: ["vault", "goal", "start", `--name=omo-${call.sessionId}`, `--intent=${call.id}`],
          mutation: true,
          capability: "vault_goal_start",
          timeoutMs: ATOMIC_VAULT_MUTATION_TIMEOUT_MS,
        },
        call,
      )
    },
    async activeIntentTurn(call) {
      const operation = "session show"
      const stdout = await run(
        { operation, args: ["session", "show", "--json", "--", call.sessionId], mutation: false },
        call,
      )
      const [session] = parseJsonContract(
        z.tuple([
          z.object({
            session_id: z.literal(call.sessionId),
            status: z.literal("active"),
            turn_count: z.number().int().nonnegative(),
          }),
          z.array(z.unknown()),
        ]),
        stdout,
        { operation, sideEffectsPossible: false },
      )
      return session.turn_count + 1
    },
    async intentShow(call) {
      const args = ["intent", "show", "--json", "--", call.id]
      const stdout = await run({ operation: "intent show", args, mutation: false }, call)
      return parseJsonContract(contracts.intentDocument, stdout, {
        operation: "intent show",
        sideEffectsPossible: false,
      })
    },
    async intentGraph(call) {
      const operation = "intent graph"
      const args = ["intent", "graph", "--json", "--", call.id]
      const stdout = await run({ operation, args, mutation: false }, call)
      return parseJsonContract(IntentGraphSchema, stdout, { operation, sideEffectsPossible: false })
    },
    async intentNew(call) {
      const kind =
        call.review !== undefined ? [`--review=${call.review}`] : call.kind === undefined ? [] : [`--kind=${call.kind}`]
      const args = ["intent", "new", ...kind, "--", call.title]
      const stdout = await run(
        {
          operation: "intent new",
          args,
          mutation: true,
          capability: "intent_new",
          timeoutMs: ATOMIC_VAULT_MUTATION_TIMEOUT_MS,
        },
        call,
      )
      const id = contracts.parseCreatedIntentId(stdout)
      if (id === undefined)
        throw indeterminate("intent new", "atomic intent new did not report the allocated intent id")
      const created = (await intentList(call)).find((intent) => intent.id === id)
      if (created === undefined) throw indeterminate("intent new", `intent ${id} is missing from the intent list`)
      return created
    },
    intentValidate(call) {
      return runConformance(
        run,
        contracts,
        { operation: "intent validate", args: ["intent", "validate", "--", call.id], mutation: false },
        call,
      )
    },
    async reviewerIdentity(call) {
      const operation = "identity show"
      const stdout = await run(
        {
          operation,
          args: ["identity", "show", "--format=json", "--", call.reviewer],
          mutation: false,
        },
        call,
      )
      return parseJsonContract(
        z.object({
          id: z.string().regex(/^[A-Z2-7]{52}$/),
          name: z.string().refine((name) => name.length > 0 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(name)),
          type: z.literal("user"),
          is_expired: z.literal(false),
        }),
        stdout,
        { operation, sideEffectsPossible: false },
      )
    },
    async intentUpdateBody(call) {
      const informedBy = call.informedBy.length === 0 ? [] : [`--informed-by=${call.informedBy.join(",")}`]
      await run(
        {
          operation: "intent update",
          args: ["intent", "update", "--body-stdin", ...informedBy, "--", call.id],
          mutation: true,
          capability: "intent_update_body",
          timeoutMs: ATOMIC_VAULT_MUTATION_TIMEOUT_MS,
          stdin: call.body,
        },
        call,
      )
    },
    intentAttest(call) {
      const args = ["intent", "attest", "--", call.id]
      return runConformance(
        run,
        contracts,
        {
          operation: "intent attest",
          args,
          mutation: true,
          capability: "intent_attest",
          timeoutMs: ATOMIC_VAULT_MUTATION_TIMEOUT_MS,
        },
        call,
      )
    },
    async intentUpdateStatus(call) {
      const session = call.sessionId === undefined ? [] : [`--session-id=${call.sessionId}`]
      const args = [
        "intent",
        "update",
        `--status=${call.status}`,
        ...session,
        ...(call.turn === undefined ? [] : [`--turn=${call.turn}`]),
        "--",
        call.id,
      ]
      await run(
        {
          operation: "intent update",
          args,
          mutation: true,
          capability: "intent_update",
          timeoutMs: ATOMIC_VAULT_MUTATION_TIMEOUT_MS,
        },
        call,
      )
      const updated = (await intentList(call)).find((intent) => intent.id === call.id)
      if (updated?.status !== call.status) {
        throw indeterminate("intent update", `intent ${call.id} does not read back with status ${call.status}`)
      }
      return updated
    },
  }
}
