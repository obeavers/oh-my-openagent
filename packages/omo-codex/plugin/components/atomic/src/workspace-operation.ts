import { randomUUID } from "node:crypto"
import { readFile, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"
import * as z from "zod"
import {
  AtomicError,
  AtomicWorkspaceDescriptorSchema,
  createAtomicWorkspaceService,
  type AtomicWorkspaceDescriptor,
} from "../../../../../atomic-core/src/index"
import { processOwnerProbe } from "@oh-my-opencode/isolation-core/process-identity"
import { readCodexAtomicPolicy } from "../../../shared/src/config-loader"
import { capability, startManagedCodex } from "./managed-codex"
import { supportsAtomicSqlite, unsupportedNodeError } from "./node-runtime"
import {
  codexManagedRecordingReceipts,
  createLaunchReceipt,
  readLaunchReceipt,
  recordManagedHook,
} from "./managed-recording"
import type { CodexBackendInvocation } from "./runtime-probe"
import { runAtomicHook } from "./runtime"
import { ownsWorkspaceSession, workspaceOwnerSession } from "./workspace-owner"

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
  z.strictObject({ operation: z.literal("validate"), ...owner, descriptor: AtomicWorkspaceDescriptorSchema }),
  z.strictObject({
    operation: z.literal("run"),
    ...teamLock,
    intent: z.string().min(1).max(256),
    prompt: z.string().min(1).max(32768),
    transport: z.enum(["codex_app", "multi_agent_v2"]),
  }),
  z.strictObject({
    operation: z.enum(["inspect", "promote", "cleanup"]),
    ...teamLock,
    descriptor: AtomicWorkspaceDescriptorSchema,
  }),
])

function assertWorkspaceOwner(input: { team: string; member: string; descriptor: AtomicWorkspaceDescriptor }) {
  if (!ownsWorkspaceSession(input, input.descriptor.session_id)) {
    throw new AtomicError("ownership_mismatch", { operation: "Codex team owner", sideEffectsPossible: false })
  }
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
    assertWorkspaceOwner(input)
    return input.descriptor
  }
  const policy = readCodexAtomicPolicy()
  if (input.operation === "policy") return { enabled: policy.authorized && supportsAtomicSqlite() }
  if (!supportsAtomicSqlite()) throw unsupportedNodeError()
  if (input.operation === "run" && input.transport !== "codex_app") {
    throw capability("MultiAgentV2 cannot launch members with an explicit sandbox cwd; select Git explicitly.")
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
  const service = await createAtomicWorkspaceService({
    home: homedir(),
    authorization: probe,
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
    return service.promote(actual.workspace_id)
  }
  if (probe.hookInstalledAgents.includes("codex") || policy.settings.recording.owner === "external") {
    throw capability("An external Atomic recorder is visible; Codex Atomic isolation is unavailable.")
  }
  if (!recorderEligible) throw capability("An exclusive OmO recorder is required for Codex Atomic isolation.")
  const nonce = randomUUID()
  const bundle = fileURLToPath(import.meta.url)
  const inventory = startManagedCodex({ cwd: repository, nonce, bundle })
  try {
    await inventory.initialize()
    await inventory.checkCwd(repository)
  } finally {
    await inventory.close()
  }
  const { descriptor, cwd: sandbox } = await service.prepare({
    cwd: repository,
    sourceView: probe.currentView,
    targetView: probe.currentView,
    sessionId: workspaceOwnerSession(input, nonce),
    executor: "codex",
    workItem: input.intent,
    leaseSeconds: 86400,
  })
  await allocated(descriptor)
  const codex = startManagedCodex({ cwd: sandbox, nonce, bundle })
  let thread: string | undefined
  let turn: string | undefined
  try {
    await codex.initialize()
    if (!codex.pid) throw capability("The Codex app-server did not start.")
    await service.setChild(descriptor.workspace_id, { kind: "process", pid: codex.pid })
    thread = await codex.open(sandbox)
    await createLaunchReceipt({
      team: input.team,
      member: input.member,
      workspace: descriptor.workspace_id,
      nonce,
      cwd: sandbox,
      repository,
      session: thread,
    })
    turn = await codex.turn(thread, `${input.prompt}\n\nYour assigned working directory is ${sandbox}.`)
  } finally {
    await codex.close()
  }
  if (!thread || !turn) throw capability("The member did not report a completed turn.")
  const stopped = await service.stop(descriptor.workspace_id, async () => {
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
        `The Codex member is not settled: its Stop receipt or clean sandbox is missing. Hook events: ${JSON.stringify(codex.events)}`,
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
  })
  return { descriptor: stopped, thread, turn, hooks: codex.events }
}
