import { isAbsolute } from "node:path"
import type { AtomicCapability } from "./capabilities"
import { type AtomicCallOptions, createAtomicRunner, requireRepositoryRelativePath } from "./client-runner"
import type { AtomicContracts } from "./contracts/families"
import { AtomicError } from "./errors"
import { createCliTransport, type AtomicProcessBinding, type AtomicTransport } from "./transport"

type SandboxCapability = "remote_sandbox" | "oci_stage"
type SandboxView = AtomicCallOptions & { readonly view: string }

export function createSandboxOperations(
  { binding, transport }: { readonly binding: AtomicProcessBinding; readonly transport: AtomicTransport },
  contracts: AtomicContracts,
  supports: (capability: AtomicCapability) => Promise<boolean | undefined>,
) {
  const run = createAtomicRunner({ transport, gate: supports })
  // A grant issued by the CLI's embedded service dies with that CLI process. When the client
  // uses a reactor or broker transport, reuse it directly so the broker's exec-handler enforces
  // reactor dispatch (or fails closed when reactor is unavailable) while keeping daemon env and circuit breaking intact.
  const openRemote =
    transport.kind === "reactor" || transport.kind === "broker"
      ? run
      : createAtomicRunner({
          transport: createCliTransport({
            ...binding,
            environment: { ...binding.environment, ATOMIC_SERVICE: "reactor" },
          }),
          gate: supports,
        })

  return {
    async requireSandboxCapability(capability: SandboxCapability) {
      if ((await supports(capability)) !== true) {
        throw new AtomicError("version_unsupported", {
          operation: "sandbox allocation",
          sideEffectsPossible: false,
          message: `atomic sandbox allocation requires the ${capability} capability`,
        })
      }
    },
    async sandboxOpen(
      call: SandboxView & {
        readonly actingAs?: string
        readonly ttlSeconds: number
        readonly capabilities: readonly string[]
      },
    ) {
      const operation = "sandbox open"
      if (!Number.isInteger(call.ttlSeconds) || call.ttlSeconds < 1 || call.ttlSeconds > 31_536_000) {
        throw new AtomicError("invalid_input", { operation, sideEffectsPossible: false })
      }
      const stdout = await openRemote(
        {
          operation,
          args: [
            "sandbox",
            "open",
            "--no-color",
            `--ttl=${call.ttlSeconds}`,
            ...(call.actingAs === undefined ? [] : [`--acting-as=${call.actingAs}`]),
            ...call.capabilities.map((capability) => `--capability=${capability}`),
            "--",
            call.view,
          ],
          capability: "remote_sandbox",
          mutation: true,
          timeoutMs: 30_000,
        },
        call,
      )
      const pointer = contracts.parseSandboxPointer(stdout)
      if (pointer.view !== call.view) throw mismatchedView(operation)
      return pointer
    },
    async sandboxMaterialize(call: AtomicCallOptions & { readonly prefix?: string }) {
      const operation = "sandbox materialize"
      const prefix =
        call.prefix === undefined ? [] : [`--prefix=${requireRepositoryRelativePath(call.prefix, operation)}`]
      return contracts.parseSandboxMaterialized(
        await run(
          {
            operation,
            args: ["sandbox", "materialize", "--no-color", ...prefix],
            capability: "remote_sandbox",
            mutation: true,
            timeoutMs: 120_000,
          },
          call,
        ),
      )
    },
    async sandboxStage(call: SandboxView & { readonly base: string; readonly outDir: string }) {
      const operation = "sandbox stage"
      if (!isAbsolute(call.outDir)) {
        throw new AtomicError("invalid_input", {
          operation,
          sideEffectsPossible: false,
          message: "Atomic OCI staging needs an absolute output directory.",
        })
      }
      const receipt = contracts.parseSandboxStaged(
        await run(
          {
            operation,
            args: ["sandbox", "stage", "--no-color", `--out=${call.outDir}`, `--base=${call.base}`, "--", call.view],
            capability: "oci_stage",
            mutation: true,
            timeoutMs: 120_000,
          },
          call,
        ),
      )
      if (receipt.view !== call.view || receipt.base !== call.base) throw mismatchedView(operation)
      return receipt
    },
  }
}

function mismatchedView(operation: string): AtomicError {
  return new AtomicError("invalid_response", {
    operation,
    sideEffectsPossible: true,
    message: `atomic ${operation} returned an unexpected view`,
  })
}

export type AtomicSandboxOperations = ReturnType<typeof createSandboxOperations>
