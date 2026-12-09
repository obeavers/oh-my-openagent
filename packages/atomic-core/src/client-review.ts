import {
  type AtomicReviewPublishResult,
  type AtomicReviewReport,
  type AtomicVersion,
  parseJsonContract,
} from "./contracts"
import type { AtomicContracts } from "./contracts/families"
import { ATOMIC_VAULT_MUTATION_TIMEOUT_MS, type AtomicCallOptions, type AtomicRunner } from "./client-runner"
import { AtomicError } from "./errors"

type AtomicReviewRequest = AtomicCallOptions & {
  readonly from?: string
  readonly to?: string
  readonly view?: string
  readonly intent?: string
  readonly change?: string
  readonly turn?: string
  readonly findings?: string
  readonly riskProfile?: string
  readonly details?: boolean
}

type AtomicReviewHtmlRequest = AtomicReviewRequest & {
  readonly output?: string
}

type AtomicReviewPublishRequest = AtomicCallOptions & {
  readonly source: string
  readonly change?: string
  readonly findings?: string
  readonly dryRun?: boolean
}

export type AtomicReviewOperations = {
  review(call: AtomicReviewRequest): Promise<AtomicReviewReport>
  reviewHtml(call: AtomicReviewHtmlRequest): Promise<string>
  reviewPublish(call: AtomicReviewPublishRequest): Promise<AtomicReviewPublishResult>
}

function requireReviewVersion(version: AtomicVersion, operation: string): void {
  if (version.major === 0 && version.minor < 23) {
    throw new AtomicError("version_unsupported", {
      operation,
      sideEffectsPossible: false,
      message: `atomic ${version.text} does not support ${operation}; Atomic 0.23.0 or newer is required`,
    })
  }
}

function reviewArgs(call: AtomicReviewRequest, formatArgs: readonly string[], operation: string): readonly string[] {
  if ((call.from !== undefined) !== (call.to !== undefined)) {
    throw new AtomicError("invalid_input", {
      operation,
      sideEffectsPossible: false,
      message: "atomic review requires both --from and --to when comparing views",
    })
  }
  return [
    "review",
    ...formatArgs,
    ...(call.from === undefined ? [] : [`--from=${call.from}`]),
    ...(call.to === undefined ? [] : [`--to=${call.to}`]),
    ...(call.view === undefined ? [] : [`--view=${call.view}`]),
    ...(call.intent === undefined ? [] : [`--intent=${call.intent}`]),
    ...(call.change === undefined ? [] : [`--change=${call.change}`]),
    ...(call.turn === undefined ? [] : [`--turn=${call.turn}`]),
    ...(call.findings === undefined ? [] : [`--findings=${call.findings}`]),
    ...(call.riskProfile === undefined ? [] : [`--risk-profile=${call.riskProfile}`]),
    ...(call.details === true ? ["--details"] : []),
  ]
}

export function createReviewOperations(
  run: AtomicRunner,
  contracts: AtomicContracts,
  version: AtomicVersion,
): AtomicReviewOperations {
  return {
    async review(call) {
      const operation = "review"
      requireReviewVersion(version, operation)
      const args = reviewArgs(call, ["--json"], operation)
      const capability = call.from !== undefined ? "review_from_to" : "review"
      const stdout = await run({ operation, args, mutation: false, capability }, call)
      return parseJsonContract(contracts.review, stdout, { operation, sideEffectsPossible: false })
    },
    async reviewHtml(call) {
      const operation = "review"
      requireReviewVersion(version, operation)
      const outputArgs = call.output === undefined ? [] : [`--output=${call.output}`]
      const args = reviewArgs(call, ["--html", "--no-open", ...outputArgs], operation)
      const capability = call.from !== undefined ? "review_from_to" : "review"
      return run({ operation, args, mutation: false, capability }, call)
    },
    async reviewPublish(call) {
      const operation = "review publish"
      requireReviewVersion(version, operation)
      if (call.source.trim().length === 0) {
        throw new AtomicError("invalid_input", {
          operation,
          sideEffectsPossible: false,
          message: "atomic review publish requires a non-empty --source intent id",
        })
      }
      const mutation = call.dryRun !== true
      const args = [
        "review",
        "publish",
        "--json",
        `--source=${call.source}`,
        ...(call.change === undefined ? [] : [`--change=${call.change}`]),
        ...(call.findings === undefined ? [] : [`--findings=${call.findings}`]),
        ...(call.dryRun === true ? ["--dry-run"] : []),
      ]
      const stdout = await run(
        {
          operation,
          args,
          mutation,
          capability: "review_publish",
          timeoutMs: ATOMIC_VAULT_MUTATION_TIMEOUT_MS,
        },
        call,
      )
      return parseJsonContract(contracts.reviewPublish, stdout, { operation, sideEffectsPossible: mutation })
    },
  }
}
