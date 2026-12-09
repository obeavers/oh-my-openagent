import type { AtomicClient } from "./client"
import type { AtomicCallOptions } from "./client-runner"
import type { AtomicContextScope, AtomicContextService } from "./context"
import { summarizeAtomicReviewReport } from "./contracts"
import { AtomicError } from "./errors"
import { createEvidenceManifest, renderEvidenceProof, verifyEvidenceManifest } from "./evidence"
import { authorAtomicIntent } from "./intent-author"
import {
  prepareAtomicIntentAttestation,
  prepareAtomicReviewCompletion,
  requireAtomicConformance,
  submitAtomicIntentReview,
} from "./intent-workflow"
import { prepareHumanAssistedReview } from "./human-assisted-review"
import type { AtomicOpLedger } from "./op-ledger"
import { createAtomicOpOperations } from "./op-operations"
import { atomicOperationInputs as inputs, parseAtomicOperationInput as parse } from "./operation-input"
import { summarizeTriageReview } from "./promotion"
import { readAtomicViewStack } from "./view-stack"
import { readAtomicWhy } from "./why"
import { discardAtomicRecording } from "./recording-journal"

const DEFAULT_SLOW_STATUS_MS = 5000

type OperationsOptions = {
  readonly client: AtomicClient
  readonly context: Pick<AtomicContextService, "search" | "invalidate">
  readonly sessionId: string
  readonly assignedIntentId?: string
  /** Durable across restarts in every adapter; without one the session forgets its own undo and restore operations. */
  readonly opLedger?: AtomicOpLedger
  readonly slowStatusThresholdMs?: number
  readonly now?: () => number
}

type OperationCall = {
  readonly tool: string
  readonly input: unknown
  readonly scope: AtomicContextScope & { readonly workspace?: { readonly sandbox_dir: string } }
  readonly signal?: AbortSignal
  /** True only when the checkout is a managed sandbox this session owns. */
  readonly ownedSandbox?: boolean
}

/** One instance per session. The adapter owns persistence of the assigned intent across restarts. */
export function createAtomicOperations(options: OperationsOptions) {
  const { client, context, sessionId } = options
  const slowStatusThresholdMs = options.slowStatusThresholdMs ?? DEFAULT_SLOW_STATUS_MS
  const now = options.now ?? (() => performance.now())
  let assignedIntentId = options.assignedIntentId
  let mutationTail = Promise.resolve()
  const ops = createAtomicOpOperations({ client, sessionId, ledger: options.opLedger })

  function serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = mutationTail.then(action)
    mutationTail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  /** Atomic's recorder gives each session its own view; other sessions can leave the checkout on theirs. */
  async function sessionView(call: AtomicCallOptions) {
    try {
      return (await client.sessionShow({ ...call, sessionId }))[0].view_name ?? undefined
    } catch (error) {
      if (!(error instanceof AtomicError)) throw error
      return undefined
    }
  }

  async function execute({ tool, input, scope, signal, ownedSandbox }: OperationCall) {
    const call: AtomicCallOptions = { cwd: scope.cwd, signal }
    async function mutate<T>(action: () => Promise<T>): Promise<T> {
      try {
        const value = await action()
        context.invalidate(scope.repository)
        return value
      } catch (error) {
        if (error instanceof AtomicError && error.sideEffectsPossible) context.invalidate(scope.repository)
        throw error
      }
    }

    switch (tool) {
      case "atomic_workspace": {
        const args = parse(tool, inputs.atomic_workspace, input)
        return serialize(() =>
          discardAtomicRecording(client, { ...call, repository: scope.repository, key: args.recording_key }),
        )
      }
      case "atomic_vcs": {
        const args = parse(tool, inputs.atomic_vcs, input)
        switch (args.operation) {
          case "status": {
            const startedAt = now()
            const status = await client.status(call)
            const elapsedMs = Math.round(now() - startedAt)
            if (elapsedMs > slowStatusThresholdMs) {
              return {
                ...status,
                slow_status_hint: `atomic status took ${elapsedMs}ms; consider adding large generated or ignored directories (such as node_modules, dist, or target) to .atomicignore to speed up status scans.`,
              }
            }
            return status
          }
          case "diff":
            return client.diff(call)
          case "log":
            return client.log({ ...call, limit: args.limit })
          case "change":
            return client.change({ ...call, hash: args.change_hash })
          case "candidates":
            return client.triageCandidates({ ...call, view: args.view, into: args.into })
          case "triage": {
            const review = await client.triageReview({ ...call, view: args.view, into: args.into })
            return { summary: summarizeTriageReview(review), review }
          }
          case "evidence_manifest":
          case "evidence_verify": {
            const evidence = {
              ...call,
              repository: scope.workspace?.sandbox_dir ?? scope.repository,
              evidenceDir: args.evidence_dir,
            }
            return args.operation === "evidence_manifest"
              ? createEvidenceManifest(client, { ...evidence, limit: args.limit })
              : verifyEvidenceManifest(client, { ...evidence, manifest: args.manifest })
          }
          case "evidence_render":
            return { markdown: renderEvidenceProof(args.manifest) }
          case "view_split": {
            const view = args.view ?? (await sessionView(call)) ?? scope.view
            return readAtomicViewStack(client, { ...call, view, limit: args.limit })
          }
          case "provenance":
            return client.provenanceShow({
              ...call,
              hash: args.change_hash,
              sign: args.sign,
              identity: args.identity,
            })
          case "review": {
            const reviewCall = {
              ...call,
              from: args.from,
              to: args.to,
              view: args.view,
              intent: args.intent,
              change: args.change,
              turn: args.turn,
              findings: args.findings,
              riskProfile: args.risk_profile,
              details: args.details,
            }
            if (args.html === true) {
              return { html: await client.reviewHtml(reviewCall) }
            }
            const report = await client.review(reviewCall)
            return { report, auditSummary: summarizeAtomicReviewReport(report) }
          }
          default: {
            const unreachable: never = args
            return unreachable
          }
        }
      }
      case "atomic_op": {
        const args = parse(tool, inputs.atomic_op, input)
        const run = () => ops.execute(args, call, ownedSandbox === true)
        return args.operation === "log" || args.operation === "show" ? run() : serialize(() => mutate(run))
      }
      case "atomic_query": {
        const args = parse(tool, inputs.atomic_query, input)
        const { operation } = args
        switch (operation) {
          case "search":
            return client.querySearch({ ...call, query: args.query, limit: args.limit })
          case "code":
            return client.queryCode({
              ...call,
              pattern: args.query,
              limit: args.limit,
              pathFilter: args.path_filter,
              fileType: args.file_type,
              caseInsensitive: args.case_insensitive,
            })
          case "entities":
            return (await client.queryEntities({ ...call, filePath: args.file_path })).slice(0, args.limit)
          case "callers":
            return (await client.queryCallers({ ...call, symbol: args.symbol })).slice(0, args.limit)
          case "plan":
            return client.queryPlan({ ...call, plan: args.plan })
          case "validate":
            return client.queryValidate({
              ...call,
              profile: args.profile,
              shape: args.shape,
              node: args.node,
            })
          case "ask":
            return client.queryAsk({ ...call, question: args.question, maxTurns: args.max_turns })
          case "neighbors": {
            const graph = await client.queryNeighbors({ ...call, nodeId: args.node_id, depth: args.depth })
            const edges =
              args.predicate === undefined ? graph.edges : graph.edges.filter((edge) => edge.kind === args.predicate)
            const endpoints = new Set(edges.flatMap((edge) => [edge.from_id, edge.to_id]))
            const nodes = (
              args.predicate === undefined ? graph.nodes : graph.nodes.filter((node) => endpoints.has(node.id))
            ).slice(0, args.limit)
            const returnedIds = new Set([args.node_id, ...nodes.map((node) => node.id)])
            return {
              nodes,
              edges: edges.filter((edge) => returnedIds.has(edge.from_id) && returnedIds.has(edge.to_id)),
            }
          }
          default: {
            const unreachable: never = operation
            return unreachable
          }
        }
      }
      case "atomic_context": {
        const args = parse(tool, inputs.atomic_context, input)
        if (args.operation === "pull") return client.vaultPull({ ...call, path: args.path, revision: args.revision })
        if (args.operation === "goal_summaries") return client.vaultGoalSummaries({ ...call, goal: args.goal })
        return context.search({
          scope,
          sessionId,
          signal,
          query: args.query,
          intentId: args.intent_id ?? assignedIntentId,
          files: args.files,
          limit: args.limit,
          budgetChars: args.budget_chars,
        })
      }
      case "atomic_session": {
        const args = parse(tool, inputs.atomic_session, input)
        switch (args.operation) {
          case "show":
            return client.sessionShow({ ...call, sessionId: args.session_id ?? sessionId })
          case "status":
            return client.agentStatus(call)
          case "attest_summary":
            return client.attestSummary({ ...call, view: args.view ?? scope.view, pending: args.pending })
          default: {
            const unreachable: never = args
            return unreachable
          }
        }
      }
      case "atomic_why":
        return readAtomicWhy(client, { ...call, ...parse(tool, inputs.atomic_why, input) })
      case "atomic_sync":
        parse(tool, inputs.atomic_sync, input)
        return serialize(() => mutate(() => client.vaultSync(call)))
      case "atomic_intent": {
        const args = parse(tool, inputs.atomic_intent, input)
        const { operation } = args
        switch (operation) {
          case "list":
            return client.intentList(call)
          case "show":
            return client.intentShow({ ...call, id: args.intent_id })
          case "graph":
            return client.intentGraph({ ...call, id: args.intent_id, maxNodes: args.max_nodes })
          case "validate":
            return client.intentValidate({ ...call, id: args.intent_id })
          case "attest":
            return prepareAtomicIntentAttestation(client, { ...call, id: args.intent_id })
          case "done":
            return prepareAtomicReviewCompletion(client, { ...call, id: args.intent_id, reviewer: args.reviewer })
          case "review":
            return serialize(() => mutate(() => prepareHumanAssistedReview(client, { ...call, ...args })))
          case "author":
            return serialize(async () => {
              const result = await mutate(() => authorAtomicIntent(client, call, args))
              if (args.kind !== "review") assignedIntentId ??= result.intent.id
              return result
            })
          case "new":
            return serialize(async () => {
              if (assignedIntentId !== undefined && args.kind === undefined && args.review === undefined) {
                throw new AtomicError("ownership_mismatch", {
                  operation: "intent new",
                  sideEffectsPossible: false,
                  message: `This session already has intent ${assignedIntentId}; specify a kind to author another intent without replacing it.`,
                })
              }
              const intent = await mutate(() =>
                client.intentNew({
                  ...call,
                  title: args.title,
                  ...(args.review === undefined ? { kind: args.kind } : { review: args.review }),
                }),
              )
              if (intent.kind !== "review") assignedIntentId ??= intent.id
              return intent
            })
          case "start":
            return serialize(async () => {
              const updated = await mutate(() =>
                client.intentUpdateStatus({
                  ...call,
                  id: args.intent_id,
                  status: "in_progress",
                  sessionId,
                }),
              )
              assignedIntentId = updated.id
              return updated
            })
          case "delete":
            return serialize(async () => {
              const result = await mutate(() => client.intentDelete({ ...call, id: args.intent_id, force: true }))
              if (assignedIntentId === args.intent_id) assignedIntentId = undefined
              return result
            })
          case "link":
            return serialize(() => mutate(() => client.intentLink({ ...call, id: args.intent_id, goal: args.goal })))
          case "publish_review": {
            const publishCall = {
              ...call,
              source: args.intent_id,
              change: args.change,
              findings: args.findings,
              dryRun: args.dry_run,
            }
            if (args.dry_run === true) {
              return client.reviewPublish(publishCall)
            }
            return serialize(() => mutate(() => client.reviewPublish(publishCall)))
          }
          case "submit_review":
            return serialize(() => submitAtomicIntentReview(client, { ...call, id: args.intent_id }, mutate))
          default: {
            const unreachable: never = operation
            return unreachable
          }
        }
      }
      case "atomic_memory": {
        const args = parse(tool, inputs.atomic_memory, input)
        if (args.operation === "list") return client.memoryList({ ...call, limit: args.limit })
        if (args.operation === "show") return client.memoryShow({ ...call, id: args.memory_id })
        if (args.operation === "verify") return client.memoryVerify({ ...call, id: args.memory_id })
        return serialize(async () => {
          const memory = await mutate(() =>
            client.memoryNew({
              ...call,
              kind: args.kind,
              text: args.text,
              derivedFrom: args.derived_from,
              about: args.about,
            }),
          )
          const target = { ...call, id: memory.id }
          let stage: "attest" | "validate" = "attest"
          try {
            requireAtomicConformance(await mutate(() => client.memoryAttest(target)), "memory attest", true)
            stage = "validate"
            requireAtomicConformance(await client.memoryValidate(target), "memory validate", true)
            return { kind: "created" as const, memory }
          } catch (error) {
            if (!(error instanceof AtomicError)) throw error
            return { kind: "partial" as const, stage, memory, error }
          }
        })
      }
      default:
        throw new AtomicError("invalid_input", { operation: "semantic tool", sideEffectsPossible: false })
    }
  }

  return { execute, assignedIntent: () => assignedIntentId, batch: ops.batch }
}
