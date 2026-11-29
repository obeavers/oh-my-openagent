import * as z from "zod"
import { requireRepositoryRelativePath } from "./client-runner"
import type { AtomicCallOptions, AtomicRunner } from "./client-runner"
import { parseJsonContract } from "./contracts"
import { parseShortConflicts } from "./contracts/conflicts"
import { atomicHash, LifecycleReceiptSchema } from "./workspace-descriptor"
import { workspaceError } from "./workspace-paths"

export const workspaceCommands = Symbol("Atomic workspace commands")

export const LifecycleRunSchema = z.object({
  run_id: z.uuid(),
  owner_agent: z.string(),
  owner_session_id: z.string(),
  executor_agent: z.string().nullable(),
  work_item_id: z.string().nullish(),
  view: z.string().nullable(),
  workdir: z.string(),
  expires_at: z.number(),
})
export type LifecycleRun = z.infer<typeof LifecycleRunSchema>
const LifecycleEndSchema = LifecycleReceiptSchema.extend({ ended: z.literal(true), lifecycle: LifecycleRunSchema })

type View = AtomicCallOptions & { readonly view: string }
type Transfer = View & { readonly target: string }
type Lease = AtomicCallOptions & { readonly run: string; readonly ttlSeconds: number }
type Begin = View & {
  readonly workdir: string
  readonly session: string
  readonly executor: string
  readonly workItem: string
  readonly ttlSeconds: number
}

export function createWorkspaceCommands(run: AtomicRunner) {
  const read = (call: AtomicCallOptions, operation: string, args: readonly string[]) =>
    run({ operation, args, mutation: false }, call)
  const mutate = (call: AtomicCallOptions, operation: string, args: readonly string[]) =>
    run({ operation, args, mutation: true, timeoutMs: 30_000 }, call)

  return {
    async updateRunRefs(call: AtomicCallOptions & { id: string; body: string }) {
      // A started intent requires this flag for body updates. It is not an insertion flag.
      await run(
        {
          operation: "update run file references",
          args: ["intent", "update", "--body-stdin", "--force", "--", call.id],
          mutation: true,
          stdin: call.body,
          timeoutMs: 30000,
        },
        call,
      )
    },
    async stageParentFiles(call: AtomicCallOptions & { files: readonly string[] }) {
      await mutate(call, "stage parent files", [
        "add",
        "--",
        ...call.files.map((path) => requireRepositoryRelativePath(path, "stage parent files")),
      ])
    },
    async sandboxCreate(call: View & { readonly destination: string; readonly source: string }) {
      await mutate(call, "sandbox create", [
        "sandbox",
        "create",
        `--dest=${call.destination}`,
        `--from=${call.source}`,
        "--",
        call.view,
      ])
    },
    async rematerializeNewSandbox(call: View & { lead: string }) {
      await mutate(call, "reset new sandbox projection", ["view", "switch", "--force", "--", call.lead])
      await mutate(call, "materialize child projection", ["view", "switch", "--", call.view])
    },
    async viewDelete(call: View) {
      await mutate(call, "view delete", ["view", "delete", "-f", "--", call.view])
    },
    async releaseSandboxView(call: View) {
      await mutate(call, "sandbox view release", ["view", "switch", "--", call.view])
    },
    async lifecycleBegin(call: Begin) {
      const operation = "agent lifecycle begin"
      const stdout = await mutate(call, operation, [
        "agent",
        "lifecycle",
        "begin",
        "--json",
        "--owner=omo",
        `--session=${call.session}`,
        `--executor=${call.executor}`,
        `--view=${call.view}`,
        `--workdir=${call.workdir}`,
        `--work-item=${call.workItem}`,
        `--ttl-seconds=${call.ttlSeconds}`,
      ])
      return parseJsonContract(LifecycleRunSchema, stdout, { operation, sideEffectsPossible: true })
    },
    async lifecycleRenew(call: Lease) {
      const operation = "agent lifecycle renew"
      const stdout = await mutate(call, operation, [
        "agent",
        "lifecycle",
        "renew",
        "--json",
        `--run-id=${call.run}`,
        `--ttl-seconds=${call.ttlSeconds}`,
      ])
      return parseJsonContract(LifecycleRunSchema, stdout, { operation, sideEffectsPossible: true })
    },
    async lifecycleResume(call: Lease) {
      await mutate(call, "agent lifecycle resume", [
        "agent",
        "lifecycle",
        "resume",
        "--json",
        `--run-id=${call.run}`,
        `--ttl-seconds=${call.ttlSeconds}`,
      ])
    },
    async lifecycleAbandon(call: Omit<Lease, "ttlSeconds">) {
      await mutate(call, "agent lifecycle abandon", ["agent", "lifecycle", "abandon", "--json", `--run-id=${call.run}`])
    },
    async lifecycleEnd(call: Omit<Lease, "ttlSeconds">) {
      const operation = "agent lifecycle end"
      const stdout = await mutate(call, operation, ["agent", "lifecycle", "end", "--json", `--run-id=${call.run}`])
      return parseJsonContract(LifecycleEndSchema, stdout, { operation, sideEffectsPossible: true })
    },
    async insertPreview(call: Transfer) {
      return read(call, "insert preview", ["insert", "preview", `--to-view=${call.target}`, "--", call.view])
    },
    async conflicts(call: AtomicCallOptions) {
      return parseShortConflicts(await read(call, "conflicts", ["conflicts", "--short", "--no-color"]))
    },
    async exactInsertSupported(call: AtomicCallOptions) {
      try {
        const help = await read(call, "insert change help", ["insert", "change", "--help"])
        return help.includes("<CHANGES>...") && help.includes("--to-view") && help.includes("--deps=false")
      } catch (error) {
        // A failed probe is not evidence that a fallback is safe.
        throw workspaceError("unsupported_capability", "insert change help", String(error))
      }
    },
    async insertRemediation(call: View & { hashes: readonly string[] }) {
      if (
        !/^omo-remediate-[0-9a-f-]{36}$/.test(call.view) ||
        !z.array(atomicHash).min(1).safeParse(call.hashes).success
      )
        throw workspaceError(
          "invalid_input",
          "remediation preview",
          "Expected exact changes and a disposable remediation view.",
        )
      await mutate(call, "remediation preview", [
        "insert",
        "change",
        `--to-view=${call.view}`,
        "--deps=false",
        "--allow-conflicts",
        "--",
        ...call.hashes,
      ])
    },
    async insertReviewed(call: Transfer & { readonly exact: boolean; readonly hashes: readonly string[] }) {
      if (!z.array(atomicHash).min(1).safeParse(call.hashes).success) {
        throw workspaceError("invalid_input", "insert", "Insertion requires complete reviewed change hashes.")
      }
      const args = call.exact
        ? ["insert", "change", `--to-view=${call.target}`, "--deps=false", "--", ...call.hashes]
        : ["insert", "view", `--to-view=${call.target}`, "--", call.view]
      await mutate(call, "insert", args)
    },
  }
}

export type AtomicWorkspaceCommands = ReturnType<typeof createWorkspaceCommands>
