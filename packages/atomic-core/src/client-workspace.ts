import * as z from "zod"
import { requireRepositoryRelativePath } from "./client-runner"
import type { AtomicCallOptions, AtomicCommand, AtomicRunner } from "./client-runner"
import { parseJsonContract } from "./contracts"
import type { AtomicContracts } from "./contracts/families"
import { atomicHash } from "./workspace-descriptor"
import { workspaceError } from "./workspace-paths"

export const workspaceCommands = Symbol("Atomic workspace commands")

export { type LifecycleRun, LifecycleRunSchema } from "./contracts/families"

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

export function createWorkspaceCommands(
  run: AtomicRunner,
  contracts: AtomicContracts,
  exactInsertCapability: (name: "insert_exact") => Promise<boolean | undefined>,
) {
  const read = (call: AtomicCallOptions, operation: string, args: readonly string[]) =>
    run({ operation, args, mutation: false }, call)
  const mutate = (
    call: AtomicCallOptions,
    command: Pick<Extract<AtomicCommand, { mutation: true }>, "operation" | "args" | "capability">,
  ) => run({ ...command, mutation: true, timeoutMs: 30_000 }, call)

  return {
    async updateRunRefs(call: AtomicCallOptions & { id: string; body: string }) {
      // A started intent requires this flag for body updates. It is not an insertion flag.
      await run(
        {
          operation: "update run file references",
          args: ["intent", "update", "--body-stdin", "--force", "--", call.id],
          mutation: true,
          capability: "intent_update_body_force",
          stdin: call.body,
          timeoutMs: 30000,
        },
        call,
      )
    },
    async stageParentFiles(call: AtomicCallOptions & { files: readonly string[] }) {
      await mutate(call, {
        operation: "stage parent files",
        capability: "add_files",
        args: ["add", "--", ...call.files.map((path) => requireRepositoryRelativePath(path, "stage parent files"))],
      })
    },
    async sandboxCreate(call: View & { readonly destination: string; readonly source: string }) {
      await mutate(call, {
        operation: "sandbox create",
        capability: "sandbox_create",
        args: ["sandbox", "create", `--dest=${call.destination}`, `--from=${call.source}`, "--", call.view],
      })
    },
    async rematerializeNewSandbox(call: View & { lead: string }) {
      await mutate(call, {
        operation: "reset new sandbox projection",
        capability: "view_switch_force",
        args: ["view", "switch", "--force", "--", call.lead],
      })
      await mutate(call, {
        operation: "materialize child projection",
        capability: "sandbox_view_release",
        args: ["view", "switch", "--", call.view],
      })
    },
    async viewDelete(call: View) {
      await mutate(call, {
        operation: "view delete",
        capability: "view_delete",
        args: ["view", "delete", "-f", "--", call.view],
      })
    },
    // Teardown of a disposable fork: its fresh checkout can hold unrecorded materialization noise.
    async discardSandboxView(call: View) {
      await mutate(call, {
        operation: "sandbox view discard",
        capability: "view_switch_force",
        args: ["view", "switch", "--force", "--", call.view],
      })
    },
    async releaseSandboxView(call: View) {
      await mutate(call, {
        operation: "sandbox view release",
        capability: "sandbox_view_release",
        args: ["view", "switch", "--", call.view],
      })
    },
    async lifecycleBegin(call: Begin) {
      const operation = "agent lifecycle begin"
      const stdout = await mutate(call, {
        operation,
        capability: "lifecycle_begin",
        args: [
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
        ],
      })
      return parseJsonContract(contracts.lifecycleRun, stdout, { operation, sideEffectsPossible: true })
    },
    async lifecycleRenew(call: Lease) {
      const operation = "agent lifecycle renew"
      const stdout = await mutate(call, {
        operation,
        capability: "lifecycle_renew",
        args: ["agent", "lifecycle", "renew", "--json", `--run-id=${call.run}`, `--ttl-seconds=${call.ttlSeconds}`],
      })
      return parseJsonContract(contracts.lifecycleRun, stdout, { operation, sideEffectsPossible: true })
    },
    async lifecycleResume(call: Lease) {
      await mutate(call, {
        operation: "agent lifecycle resume",
        capability: "lifecycle_resume",
        args: ["agent", "lifecycle", "resume", "--json", `--run-id=${call.run}`, `--ttl-seconds=${call.ttlSeconds}`],
      })
    },
    async lifecycleAbandon(call: Omit<Lease, "ttlSeconds">) {
      await mutate(call, {
        operation: "agent lifecycle abandon",
        capability: "lifecycle_abandon",
        args: ["agent", "lifecycle", "abandon", "--json", `--run-id=${call.run}`],
      })
    },
    async lifecycleEnd(call: Omit<Lease, "ttlSeconds">) {
      const operation = "agent lifecycle end"
      const stdout = await mutate(call, {
        operation,
        capability: "lifecycle_end",
        args: ["agent", "lifecycle", "end", "--json", `--run-id=${call.run}`],
      })
      return parseJsonContract(contracts.lifecycleEnd, stdout, { operation, sideEffectsPossible: true })
    },
    async insertPreview(call: Transfer) {
      return read(call, "insert preview", ["insert", "preview", `--to-view=${call.target}`, "--", call.view])
    },
    async conflicts(call: AtomicCallOptions) {
      return contracts.parseShortConflicts(
        await run(
          {
            operation: "conflicts",
            args: ["conflicts", "--short", "--no-color"],
            mutation: false,
            capability: "conflicts_short",
          },
          call,
        ),
      )
    },
    async exactInsertSupported(_call: AtomicCallOptions) {
      const supported = await exactInsertCapability("insert_exact")
      // A failed probe is not evidence that a fallback is safe.
      if (supported === undefined) {
        throw workspaceError(
          "unsupported_capability",
          "insert change help",
          "Could not establish exact insert support.",
        )
      }
      return supported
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
      await mutate(call, {
        operation: "remediation preview",
        capability: "insert_allow_conflicts",
        args: ["insert", "change", `--to-view=${call.view}`, "--deps=false", "--allow-conflicts", "--", ...call.hashes],
      })
    },
    async insertReviewed(call: Transfer & { readonly exact: boolean; readonly hashes: readonly string[] }) {
      if (!z.array(atomicHash).min(1).safeParse(call.hashes).success) {
        throw workspaceError("invalid_input", "insert", "Insertion requires complete reviewed change hashes.")
      }
      const args = call.exact
        ? ["insert", "change", `--to-view=${call.target}`, "--deps=false", "--", ...call.hashes]
        : ["insert", "view", `--to-view=${call.target}`, "--", call.view]
      await mutate(call, { operation: "insert", args, capability: call.exact ? "insert_exact" : "insert_view" })
    },
  }
}

export type AtomicWorkspaceCommands = ReturnType<typeof createWorkspaceCommands>
