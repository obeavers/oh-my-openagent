import {
  type AtomicBlameLine,
  type AtomicChange,
  type AtomicDiff,
  type AtomicLogEntry,
  type AtomicProvenanceTrace,
  AtomicProvenanceTraceSchema,
  type AtomicStatus,
  type AtomicTriageCandidates,
  type AtomicTriageReview,
  type AtomicViewList,
  parseAtomicBlame,
  parseJsonContract,
} from "./contracts"
import { type AtomicCallOptions, type AtomicRunner, requireRepositoryRelativePath } from "./client-runner"
import type { AtomicContracts } from "./contracts/families"

const READ = { sideEffectsPossible: false }

export type AtomicVcsOperations = {
  status(call: AtomicCallOptions): Promise<AtomicStatus>
  diff(call: AtomicCallOptions): Promise<AtomicDiff>
  log(
    call: AtomicCallOptions & {
      readonly limit?: number
      readonly view?: string
      readonly all?: boolean
      readonly path?: string
    },
  ): Promise<readonly AtomicLogEntry[]>
  change(call: AtomicCallOptions & { readonly hash: string }): Promise<AtomicChange>
  blame(call: AtomicCallOptions & { readonly path: string }): Promise<AtomicBlameLine[]>
  provenanceTrace(call: AtomicCallOptions & { readonly hash: string }): Promise<AtomicProvenanceTrace>
  viewList(call: AtomicCallOptions): Promise<AtomicViewList>
  triageReview(
    call: AtomicCallOptions & { readonly view?: string; readonly into?: string; readonly walkthrough?: boolean },
  ): Promise<AtomicTriageReview>
  triageReviewHtml(
    call: AtomicCallOptions & { readonly view?: string; readonly into?: string; readonly output: string },
  ): Promise<void>
  triageCandidates(
    call: AtomicCallOptions & { readonly view?: string; readonly into?: string },
  ): Promise<AtomicTriageCandidates>
}

function triageArgs(
  command: "review" | "candidates",
  call: { readonly view?: string; readonly into?: string },
  format: readonly string[],
) {
  const into = call.into === undefined ? [] : [`--into=${call.into}`]
  const view = call.view === undefined ? [] : ["--", call.view]
  return ["triage", command, ...format, ...into, ...view]
}

export function createVcsOperations(run: AtomicRunner, contracts: AtomicContracts): AtomicVcsOperations {
  return {
    async status(call) {
      const stdout = await run({ operation: "status", args: ["status", "--json"], mutation: false }, call)
      return parseJsonContract(contracts.status, stdout, { operation: "status", ...READ })
    },
    async diff(call) {
      const stdout = await run({ operation: "diff", args: ["diff", "--json"], mutation: false }, call)
      return parseJsonContract(contracts.diff, stdout, { operation: "diff", ...READ })
    },
    async log(call) {
      const count = call.limit === undefined ? [] : [`--count=${call.limit}`]
      const view = call.view === undefined ? [] : [`--view=${call.view}`]
      const path = call.path === undefined ? [] : [`--path=${requireRepositoryRelativePath(call.path, "log")}`]
      const args = ["log", "--format", "json", ...count, ...view, ...path, ...(call.all ? ["--all"] : [])]
      const stdout = await run({ operation: "log", args, mutation: false }, call)
      return parseJsonContract(contracts.log, stdout, { operation: "log", ...READ })
    },
    async change(call) {
      const args = ["change", "--format", "json", "--", call.hash]
      const stdout = await run({ operation: "change", args, mutation: false }, call)
      return parseJsonContract(contracts.change, stdout, { operation: "change", ...READ })
    },
    async blame(call) {
      const path = requireRepositoryRelativePath(call.path, "blame")
      const args = ["blame", "--no-color", "--", path]
      const stdout = await run({ operation: "blame", args, mutation: false }, call)
      return parseAtomicBlame(stdout)
    },
    async provenanceTrace(call) {
      const args = ["provenance", "trace", "--json", "--", call.hash]
      const stdout = await run({ operation: "provenance trace", args, mutation: false }, call)
      return parseJsonContract(AtomicProvenanceTraceSchema, stdout, { operation: "provenance trace", ...READ })
    },
    async viewList(call) {
      const stdout = await run({ operation: "view list", args: ["view", "list", "--json"], mutation: false }, call)
      return parseJsonContract(contracts.views, stdout, { operation: "view list", ...READ })
    },
    async triageReview(call) {
      const format = call.walkthrough ? ["--walkthrough", "--json"] : ["--json"]
      const stdout = await run(
        { operation: "triage review", args: triageArgs("review", call, format), mutation: false },
        call,
      )
      return parseJsonContract(contracts.triageReview, stdout, { operation: "triage review", ...READ })
    },
    async triageReviewHtml(call) {
      await run(
        {
          operation: "triage review",
          args: triageArgs("review", call, ["--walkthrough", "--html", "--no-open", `--output=${call.output}`]),
          mutation: false,
        },
        call,
      )
    },
    async triageCandidates(call) {
      const stdout = await run(
        { operation: "triage candidates", args: triageArgs("candidates", call, ["--json"]), mutation: false },
        call,
      )
      return parseJsonContract(contracts.triageCandidates, stdout, { operation: "triage candidates", ...READ })
    },
  }
}
