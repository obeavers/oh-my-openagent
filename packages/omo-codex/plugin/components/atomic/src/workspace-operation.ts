import { randomUUID } from "node:crypto"
import { readFile, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import * as z from "zod"
import {
  AtomicError,
  AtomicWorkspaceDescriptorSchema,
  configuredSandboxHandoff,
  createAtomicRecordingGuard,
  createAtomicWorkspaceService,
  createIntentKickoff,
  type AtomicWorkspaceDescriptor,
} from "../../../../../atomic-core/src/index"
import { processOwnerProbe } from "@oh-my-opencode/isolation-core/process-identity"
import { readCodexAtomicPolicy } from "../../../shared/src/config-loader"
import { verifyCachedHookInventory } from "./hook-inventory-cache"
import { capability, startManagedCodex } from "./managed-codex"
import { supportsAtomicSqlite, unsupportedNodeError } from "./node-runtime"
import { codexManagedRecordingReceipts, readLaunchReceipt, recordManagedHook } from "./managed-recording"
import { codexAtomicCliPath, type CodexBackendInvocation } from "./runtime-probe"
import { openSessionOperations, runAtomicHook } from "./runtime"
import { runManagedMember } from "./workspace-member-run"
import { ownsWorkspaceSession, teamRunOwnerSession, workspaceOwnerSession } from "./workspace-owner"

const WORKSPACE_ID_PATTERN = /^atomic-[0-9a-f]{32}$/
const RUN_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/
const MISSING_STARTED_INTENT_MESSAGE =
  "No started Atomic intent found. Run atomic_intent author and atomic_intent start before launching an isolated team member."

const owner = {
  team: z.uuid(),
  member: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[^\u0000-\u001f\u007f]+$/),
}
const teamLock = {
  ...owner,
  teamDir: z.string().refine(isAbsolute),
}
const request = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("policy") }),
  z.strictObject({
    operation: z.literal("validate"),
    team: owner.team,
    members: z
      .array(z.strictObject({ member: owner.member, descriptor: AtomicWorkspaceDescriptorSchema }))
      .min(1)
      .max(64),
  }),
  z.strictObject({
    operation: z.literal("list"),
    team: owner.team,
    teamDir: z.string().refine(isAbsolute),
    member: owner.member.optional(),
    run_id: z.string().regex(RUN_ID_PATTERN).optional(),
  }),
  z.strictObject({
    operation: z.literal("run"),
    ...teamLock,
    intent: z.string().min(1).max(256).optional(),
    prompt: z.string().min(1).max(32768),
    transport: z.enum(["codex_app", "multi_agent_v2"]),
  }),
  z.strictObject({
    operation: z.literal("remediate"),
    ...teamLock,
    descriptor: AtomicWorkspaceDescriptorSchema.optional(),
    workspace_id: z.string().regex(WORKSPACE_ID_PATTERN).optional(),
    remediates: z.string().regex(WORKSPACE_ID_PATTERN).optional(),
    run_id: z.string().regex(RUN_ID_PATTERN).optional(),
  }),
  z.strictObject({
    operation: z.enum(["inspect", "promote", "cleanup"]),
    ...teamLock,
    descriptor: AtomicWorkspaceDescriptorSchema,
  }),
  z.strictObject({
    operation: z.literal("finish_run"),
    team: owner.team,
    teamDir: z.string().refine(isAbsolute),
    workspaces: z.array(z.string().min(1)).min(1).max(64),
  }),
])

function assertWorkspaceOwner(input: { team: string; member: string; descriptor: AtomicWorkspaceDescriptor }) {
  if (!ownsWorkspaceSession(input, input.descriptor.session_id)) {
    throw new AtomicError("ownership_mismatch", { operation: "Codex team owner", sideEffectsPossible: false })
  }
}

function teamOwnsWorkspace(
  input: { readonly team: string; readonly member?: string },
  descriptor: AtomicWorkspaceDescriptor,
): boolean {
  if (descriptor.executor !== "codex") return false
  if (input.member !== undefined) {
    return ownsWorkspaceSession({ team: input.team, member: input.member }, descriptor.session_id)
  }
  return (
    descriptor.run_id === input.team ||
    descriptor.session_id.startsWith(`codex-team:${input.team}:`) ||
    descriptor.session_id.startsWith(`${input.team}:`)
  )
}

function readQueuedPhase(queued: unknown): string | undefined {
  if (typeof queued !== "object" || queued === null || !("item" in queued)) return undefined
  const item = (queued as { item?: unknown }).item
  if (typeof item !== "object" || item === null || !("phase" in item)) return undefined
  const phase = (item as { phase?: unknown }).phase
  return typeof phase === "string" ? phase : undefined
}

const lockedTeam = z.object({ teamId: z.uuid() })
const lockOwner = z.object({ pid: z.number().int() })

async function holdsTeamLock(input: { team: string; teamDir: string }) {
  const team = lockedTeam.safeParse(JSON.parse(await readFile(join(input.teamDir, "team.json"), "utf8")))
  const lock = lockOwner.safeParse(JSON.parse(await readFile(join(input.teamDir, ".team.lock", "owner.json"), "utf8")))
  return team.success && team.data.teamId === input.team && lock.success && lock.data.pid === process.ppid
}

function readyDescriptor(value: AtomicWorkspaceDescriptor, actual: AtomicWorkspaceDescriptor) {
  if (
    actual.workspace_id !== value.workspace_id ||
    actual.session_id !== value.session_id ||
    actual.sandbox_dir !== value.sandbox_dir ||
    actual.view !== value.view ||
    actual.repository_root !== value.repository_root ||
    actual.executor !== "codex"
  ) {
    throw new AtomicError("ownership_mismatch", { operation: "Codex workspace", sideEffectsPossible: false })
  }
}

export async function runWorkspace(
  raw: unknown,
  allocated: (descriptor: AtomicWorkspaceDescriptor) => Promise<void>,
  invocation: CodexBackendInvocation,
) {
  const parsed = request.safeParse(raw)
  if (!parsed.success)
    throw new AtomicError("invalid_input", { operation: "Codex workspace", sideEffectsPossible: false })
  const input = parsed.data
  if (input.operation === "validate") {
    for (const entry of input.members) assertWorkspaceOwner({ team: input.team, ...entry })
    return input.members.map((entry) => entry.descriptor)
  }
  const policy = readCodexAtomicPolicy()
  const { isolation } = policy.settings
  const teamIsolationEnabled = isolation.enabled && isolation.teams
  if (input.operation === "policy") {
    return { enabled: policy.authorized && teamIsolationEnabled && supportsAtomicSqlite() }
  }
  if (!supportsAtomicSqlite()) throw unsupportedNodeError()
  if (input.operation === "run" && input.transport !== "codex_app") {
    throw capability("MultiAgentV2 cannot launch members with an explicit sandbox cwd; select Git explicitly.")
  }
  if (input.operation === "run" && !teamIsolationEnabled) {
    throw capability(
      "Atomic team isolation is disabled by atomic.isolation.enabled or atomic.isolation.teams; select Git explicitly.",
    )
  }
  if (input.operation === "run" && input.intent === undefined && isolation.intent_policy === "require_started") {
    throw new AtomicError("invalid_input", {
      operation: "Codex workspace",
      sideEffectsPossible: false,
      message: MISSING_STARTED_INTENT_MESSAGE,
    })
  }
  if (!(await holdsTeamLock(input))) {
    throw new AtomicError("ownership_mismatch", { operation: "Codex team lock", sideEffectsPossible: false })
  }
  const cwd = await realpath(process.cwd())
  const backend = await invocation.get(cwd, policy)
  const probe = backend.probe
  if (input.operation === "run" && backend.mode !== "broker")
    throw capability("Codex managed recording requires the Atomic broker.")
  if (probe.kind === "unavailable") throw probe.error
  if (probe.kind !== "ready") {
    throw new AtomicError("unauthorized", { operation: "Codex workspace", sideEffectsPossible: false })
  }
  const repository = await realpath(probe.repositoryRoot)
  const recorderEligible =
    policy.settings.recording.enabled &&
    policy.settings.recording.owner !== "external" &&
    probe.capabilities.recording &&
    !probe.hookInstalledAgents.includes("codex")
  const resolvedHome = process.env["HOME"] || process.env["USERPROFILE"] || homedir()

  if (input.operation === "list") {
    const guard = await createAtomicRecordingGuard({
      client: probe.client,
      home: resolvedHome,
      repository,
      sandboxRoot: isolation.sandbox_root,
    })
    const workspaces: AtomicWorkspaceDescriptor[] = []
    for (const id of await guard.store.ids()) {
      try {
        const descriptor = await guard.store.load(id)
        if (!teamOwnsWorkspace(input, descriptor)) continue
        if (input.run_id !== undefined && descriptor.run_id !== input.run_id) continue
        workspaces.push(descriptor)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        process.stderr.write(`[atomic] Skipping unreadable workspace ${id}: ${message}\n`)
      }
    }
    return { workspaces }
  }

  const service = await createAtomicWorkspaceService({
    home: resolvedHome,
    isolation,
    sandboxRoot: isolation.sandbox_root,
    timeoutMs: isolation.timeout_ms,
    authorization: probe,
    integrateRunChild: backend.integrateRunChild,
    recorderHealthy: async ({ sessionId, workspaceId }) =>
      recorderEligible &&
      (await backend.health(workspaceId === undefined ? sessionId : undefined)).healthy &&
      !(await codexManagedRecordingReceipts(repository)).some(
        (entry) => entry.pending !== undefined && (workspaceId === undefined || entry.workspace === workspaceId),
      ),
    invalidateContext: () => undefined,
    warn: (message) => process.stderr.write(`${message}\n`),
    ownerProbe: {
      async pidAlive(pid, start) {
        // Require the same durable team and active lock holder before answering for its Core owner.
        return (await holdsTeamLock(input)) ? processOwnerProbe.pidAlive(pid, start) : "unknown"
      },
    },
  })
  if (input.operation === "finish_run") {
    return service.finishRunDetailed({
      runId: input.team,
      sessionId: teamRunOwnerSession(input.team),
      workspaces: input.workspaces,
      explicit: true,
      audit: isolation.audit,
    })
  }
  if (input.operation === "remediate") {
    const targetId = input.remediates ?? input.workspace_id ?? input.descriptor?.workspace_id
    if (targetId === undefined) {
      throw new AtomicError("invalid_input", {
        operation: "remediate",
        sideEffectsPossible: false,
        message: "remediate requires descriptor, remediates, or workspace_id.",
      })
    }
    const actual = await service.load(targetId)
    if (input.descriptor !== undefined) readyDescriptor(input.descriptor, actual)
    if (actual.executor !== "codex") {
      throw new AtomicError("ownership_mismatch", { operation: "remediate", sideEffectsPossible: false })
    }
    assertWorkspaceOwner({ team: input.team, member: input.member, descriptor: actual })
    const targetRunId = input.run_id ?? actual.run_id
    if (!targetRunId || actual.run_id !== targetRunId) {
      throw new AtomicError("invalid_input", {
        operation: "remediate",
        sideEffectsPossible: false,
        message: "Remediation requires a workspace belonging to an Atomic run.",
      })
    }
    const queued = backend.inspectRunChild ? await backend.inspectRunChild(targetId) : null
    const queuedPhase = readQueuedPhase(queued)
    if (queuedPhase !== undefined && queuedPhase !== "remediation") {
      throw new AtomicError("invalid_input", {
        operation: "remediate",
        sideEffectsPossible: false,
        message: "Workspace is not awaiting remediation.",
      })
    }
    const prepared = await service.prepare({
      cwd: repository,
      runId: targetRunId,
      remediates: targetId,
      sessionId: workspaceOwnerSession(input, randomUUID()),
      recorderSessionId: teamRunOwnerSession(input.team),
      executor: "codex",
      workItem: actual.work_item,
      leaseSeconds: isolation.lease_seconds,
      handoff: configuredSandboxHandoff(isolation),
    })
    await allocated(prepared.descriptor)
    return {
      run_id: targetRunId,
      remediates: targetId,
      cwd: prepared.cwd,
      descriptor: prepared.descriptor,
    }
  }
  if (input.operation !== "run") {
    assertWorkspaceOwner(input)
    const actual = await service.load(input.descriptor.workspace_id)
    readyDescriptor(input.descriptor, actual)
    if (input.operation === "inspect")
      return {
        ...actual,
        ...(actual.run_id && backend.inspectRunChild
          ? { mergeQueue: await backend.inspectRunChild(actual.workspace_id) }
          : {}),
      }
    if (input.operation === "cleanup") return service.cleanup(actual.workspace_id)
    if (actual.run_id !== undefined) {
      const descriptor = actual.phase === "integrated" ? actual : await service.integrate(actual.workspace_id)
      return { kind: "integrated", descriptor } as const
    }
    return service.promote(actual.workspace_id, isolation.audit)
  }
  if (probe.hookInstalledAgents.includes("codex") || policy.settings.recording.owner === "external") {
    throw capability("An external Atomic recorder is visible; Codex Atomic isolation is unavailable.")
  }
  if (!recorderEligible) throw capability("An exclusive OmO recorder is required for Codex Atomic isolation.")
  const nonce = randomUUID()
  const bundle = codexAtomicCliPath()
  await verifyCachedHookInventory({
    repository,
    bundle,
    verify: async () => {
      const inventory = startManagedCodex({ cwd: repository, nonce, bundle })
      try {
        await inventory.initialize()
        await inventory.checkCwd(repository)
      } finally {
        await inventory.close()
      }
    },
  })
  const runId = input.team
  const runView = `omo-run-${runId}`
  const runOwner = teamRunOwnerSession(runId)
  let resolvedIntent = input.intent
  if (resolvedIntent === undefined) {
    const intents = await probe.client.intentList({ cwd: repository })
    resolvedIntent = intents.find((entry) => entry.status === "in_progress")?.id
    if (resolvedIntent === undefined) {
      const operations = openSessionOperations({
        sessionId: runOwner,
        intent: undefined,
        client: probe.client,
        context: backend.context(policy.settings.context, () => undefined),
        repository,
      })
      const scope = await backend.scope(repository)
      const kickoff = createIntentKickoff(probe.client, (_session, code) =>
        process.stderr.write(`[atomic] Intent kickoff skipped: ${code}\n`),
      )
      const title = input.prompt.trim().replace(/\s+/g, " ").slice(0, 120) || "Codex team member work"
      resolvedIntent = await kickoff.start(runOwner, title, async () => ({
        operations,
        scope,
        save: () => undefined,
      }))
    }
    if (resolvedIntent === undefined) {
      throw new AtomicError("invalid_input", {
        operation: "Codex workspace",
        sideEffectsPossible: false,
        message: "Auto-kickoff could not create and start an Atomic intent.",
      })
    }
  } else if (isolation.intent_policy === "auto_kickoff") {
    const intents = await probe.client.intentList({ cwd: repository })
    const existing = intents.find((entry) => entry.id === resolvedIntent)
    if (existing !== undefined && existing.status !== "in_progress") {
      await probe.client.intentUpdateStatus({ cwd: repository, id: resolvedIntent, status: "in_progress" })
    }
  }
  const views = await probe.client.viewList({ cwd: repository })
  if (!views.views.some((view) => view.name === runView)) {
    await service.createRun({
      cwd: repository,
      runId,
      sessionId: runOwner,
      workItem: resolvedIntent,
      promotion: "manual",
    })
  }
  const { descriptor, thread, turn, events } = await runManagedMember({
    service,
    isolation,
    owner: { team: input.team, member: input.member, session: workspaceOwnerSession(input, nonce) },
    repository,
    view: probe.currentView,
    runId,
    recorderSessionId: runOwner,
    intent: resolvedIntent,
    prompt: input.prompt,
    nonce,
    allocated,
    start: (cwd) => startManagedCodex({ cwd, nonce, bundle }),
  })
  const stopped = await service.stop(
    descriptor.workspace_id,
    async () => {
      const receipt = await readLaunchReceipt(thread)
      const port = backend.recording
      if (!port) throw capability("The managed recorder is unavailable.")
      const recordingKey = { sessionId: thread, generation: 1 }
      const budget = { timeoutMs: policy.settings.recording.timeout_ms }
      const flushed = await port.flush(recordingKey, budget)
      const status = await probe.client.status({ cwd: descriptor.sandbox_dir })
      if (
        !receipt ||
        receipt.nonce !== nonce ||
        receipt.workspace !== descriptor.workspace_id ||
        flushed.pending ||
        flushed.blocked ||
        flushed.failure ||
        flushed.lastStoppedTurnId !== turn ||
        !status.clean ||
        status.entries.length ||
        status.view !== descriptor.view ||
        (await realpath(status.repository_root)) !== descriptor.sandbox_dir
      ) {
        throw capability(
          `The Codex member is not settled: its Stop receipt or clean sandbox is missing. Hook events: ${JSON.stringify(events)}`,
        )
      }
      // Some app-server builds do not run SessionEnd on archive. We own this
      // server and know it has closed. The recorder receipt deduplicates a native end.
      const end = {
        hook_event_name: "SessionEnd",
        session_id: thread,
        cwd: descriptor.sandbox_dir,
        transcript_path: null,
        reason: "other",
      } as const
      await recordManagedHook(end, policy, invocation, nonce)
      const ended = await port.flush(recordingKey, budget)
      if (!ended.ackedVerbs.includes("session-end") || ended.pending || ended.blocked || ended.failure) {
        throw capability("The closed Codex session has no completed Atomic SessionEnd receipt.")
      }
      await runAtomicHook(end, policy, invocation)
    },
    thread,
  )
  return { descriptor: stopped, thread, turn, hooks: events }
}
