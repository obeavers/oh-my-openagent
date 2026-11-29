import type { AtomicClient } from "./client"
import type { AtomicCallOptions } from "./client-runner"
import type { AtomicConformance } from "./contracts"
import { AtomicError } from "./errors"
import { reviewTarget } from "./intent-author"

const ATTESTABLE_OMISSION =
  /^\[IntentShape\] \S+ (?:\(attributedTo\): author \(attributedTo\) must be present as a DID|\(proof\): intent must carry a Data Integrity proof)$/

export function requireAtomicConformance(verdict: AtomicConformance, operation: string, mutated: boolean): void {
  if (!verdict.conforms) {
    throw new AtomicError("review_blocked", {
      operation,
      sideEffectsPossible: mutated,
      diagnostic: verdict.violations.join("\n"),
    })
  }
}

export async function submitAtomicIntentReview(
  client: AtomicClient,
  call: AtomicCallOptions & { readonly id: string },
  mutate: <T>(action: () => Promise<T>) => Promise<T>,
) {
  const operation = "intent submit_review"
  await mutate(() => client.vaultSync(call))
  const initial = await client.intentValidate(call)
  if (
    !initial.conforms &&
    initial.violations.length > 0 &&
    initial.violations.every((entry) => ATTESTABLE_OMISSION.test(entry))
  ) {
    return prepareAtomicIntentAttestation(client, call)
  }
  requireAtomicConformance(initial, operation, true)
  return mutate(() => client.intentUpdateStatus({ ...call, status: "needs-review" }))
}

function shellCommand(...args: readonly string[]): string {
  if (args.some((arg) => /[\p{Cc}\p{Zl}\p{Zp}]/u.test(arg))) {
    throw new AtomicError("invalid_input", { operation: "human review command", sideEffectsPossible: false })
  }
  return args.map((arg) => (/^[\w./:=-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`)).join(" ")
}

type IntentCall = AtomicCallOptions & { readonly id: string }
type ReviewerCall = AtomicCallOptions & { readonly reviewer: string }

export async function prepareAtomicIntentAttestation(client: AtomicClient, call: IntentCall) {
  const intent = await client.intentShow(call)
  if (intent.kind === "review") {
    throw new AtomicError("review_blocked", {
      operation: "intent attest",
      sideEffectsPossible: false,
      message: "Use the reviewer path (done) to prepare an independent review attestation.",
    })
  }
  return {
    kind: "human_assisted" as const,
    command: `${shellCommand("cd", "--", call.cwd)} && ${shellCommand(client.executable, "intent", "attest", "--", call.id)}`,
  }
}

export async function requireIndependentReviewer(client: AtomicClient, call: ReviewerCall, author: string | undefined) {
  const identity = await client.reviewerIdentity(call)
  if (author === undefined || author === `did:atomic:${identity.id}`) {
    throw new AtomicError("review_blocked", {
      operation: "intent done",
      sideEffectsPossible: false,
      message: "The reviewed intent must be signed by a different identity before the reviewer can complete it.",
    })
  }
  return identity.name
}

export function reviewCompletionCommand(client: AtomicClient, call: IntentCall & { readonly reviewer: string }) {
  return [
    shellCommand("cd", "--", call.cwd),
    shellCommand(client.executable, "vault", "sync"),
    shellCommand(client.executable, "intent", "update", "--status=done", "--", call.id),
    shellCommand(client.executable, "intent", "attest", `--identity=${call.reviewer}`, "--", call.id),
  ].join(" && ")
}

export async function prepareAtomicReviewCompletion(client: AtomicClient, call: IntentCall & ReviewerCall) {
  const intent = await client.intentShow(call)
  const review = intent.dependsOn?.filter(({ edge }) => edge === "reviews")
  const target = reviewTarget.safeParse(review?.[0]?.to)
  if (intent.kind !== "review" || review?.length !== 1 || !target.success || target.data === intent["@id"]) {
    throw new AtomicError("review_blocked", {
      operation: "intent done",
      sideEffectsPossible: false,
      message: "Only a review intent linked to one reviewed intent can be completed on the reviewer path.",
    })
  }
  const work = await client.intentShow({ ...call, id: target.data.slice("urn:atomic:intent:".length) })
  const reviewer = await requireIndependentReviewer(client, call, work.attributedTo)
  return { kind: "human_assisted" as const, command: reviewCompletionCommand(client, { ...call, reviewer }) }
}
