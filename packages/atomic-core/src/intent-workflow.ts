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

const ATTESTABLE_RESULT_PATH = /(?:^|[:/#])(?:attributedTo|proof)$/

export function isAttestableOmission(conformance: AtomicConformance): boolean {
  if (conformance.results !== undefined && conformance.results.length > 0) {
    return conformance.results.every((result) => {
      if (ATTESTABLE_OMISSION.test(result.message)) return true
      const shape = result.source_shape
      const path = result.result_path
      return (
        typeof shape === "string" &&
        typeof path === "string" &&
        shape.endsWith("IntentShape") &&
        ATTESTABLE_RESULT_PATH.test(path)
      )
    })
  }
  return conformance.violations.length > 0 && conformance.violations.every((entry) => ATTESTABLE_OMISSION.test(entry))
}

export async function submitAtomicIntentReview(
  client: AtomicClient,
  call: AtomicCallOptions & { readonly id: string },
  mutate: <T>(action: () => Promise<T>) => Promise<T>,
) {
  const operation = "intent submit_review"
  await mutate(() => client.vaultSync(call))
  const initial = await client.intentValidate(call)
  if (!initial.conforms && isAttestableOmission(initial)) {
    return prepareAtomicIntentAttestation(client, call)
  }
  requireAtomicConformance(initial, operation, true)
  return mutate(() => client.intentUpdateStatus({ ...call, status: "needs-review" }))
}

function quoteWin32Arg(arg: string): string {
  if (/^[\w./:\\=-]+$/.test(arg)) return arg
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")
  return `"${escaped}"`
}

function shellCommand(platform: NodeJS.Platform, ...args: readonly string[]): string {
  if (args.some((arg) => /[\p{Cc}\p{Zl}\p{Zp}]/u.test(arg))) {
    throw new AtomicError("invalid_input", { operation: "human review command", sideEffectsPossible: false })
  }
  if (platform === "win32") {
    return args.map(quoteWin32Arg).join(" ")
  }
  return args.map((arg) => (/^[\w./:=-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`)).join(" ")
}

function cdCommand(cwd: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? shellCommand(platform, "cd", "/d", cwd) : shellCommand(platform, "cd", "--", cwd)
}

type IntentCall = AtomicCallOptions & { readonly id: string }
type ReviewerCall = AtomicCallOptions & { readonly reviewer: string }

export async function prepareAtomicIntentAttestation(
  client: AtomicClient,
  call: IntentCall,
  platform: NodeJS.Platform = process.platform,
) {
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
    command: `${cdCommand(call.cwd, platform)} && ${shellCommand(platform, client.executable, "intent", "attest", "--", call.id)}`,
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

export function reviewCompletionCommand(
  client: AtomicClient,
  call: IntentCall & { readonly reviewer: string },
  platform: NodeJS.Platform = process.platform,
) {
  return [
    cdCommand(call.cwd, platform),
    shellCommand(platform, client.executable, "vault", "sync"),
    shellCommand(platform, client.executable, "intent", "update", "--status=done", "--", call.id),
    shellCommand(platform, client.executable, "intent", "attest", `--identity=${call.reviewer}`, "--", call.id),
  ].join(" && ")
}

export async function prepareAtomicReviewCompletion(
  client: AtomicClient,
  call: IntentCall & ReviewerCall,
  platform: NodeJS.Platform = process.platform,
) {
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
  return { kind: "human_assisted" as const, command: reviewCompletionCommand(client, { ...call, reviewer }, platform) }
}
