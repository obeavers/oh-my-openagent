import type { OwnerProbe } from "@oh-my-opencode/isolation-core/owner"
import { processOwnerProbe } from "@oh-my-opencode/isolation-core/process-identity"
import { realpath } from "node:fs/promises"
import { isAbsolute } from "node:path"
import { AtomicError } from "./errors"
import { resolveGitBridgeExecutable } from "./executable"
import { requireOwnedGitDraft } from "./git-bridge-owner"
import { createAtomicMutationLock } from "./mutation-lock"
import { atomicOperationMutates, parseAtomicGitBridgeInput } from "./operation-input"
import { connectAtomic, type AtomicProbeOptions } from "./probe"

const TOOL = "atomic_git_bridge"

type BridgeOptions = AtomicProbeOptions & { readonly home: string; readonly ownerProbe?: OwnerProbe }

async function gitCheckout(options: BridgeOptions) {
  const { cwd, signal, spawn, platform, environment } = options
  const resolved = await resolveGitBridgeExecutable({ cwd, platform, pathValue: environment["PATH"] })
  if (resolved === undefined) {
    throw new AtomicError("binary_missing", {
      operation: TOOL,
      sideEffectsPossible: false,
      message: "Git was not found on a trusted PATH.",
    })
  }
  const executable = resolved
  async function git(args: readonly string[], allowedExit = 0) {
    const result = await spawn({ executable, args, cwd, signal, environment, timeoutMs: 1500, outputLimitBytes: 8192 })
    if (result.kind === "exited" && (result.exitCode === 0 || result.exitCode === allowedExit)) return result
    throw new AtomicError("command_failed", { operation: TOOL, sideEffectsPossible: false })
  }
  const top = (await git(["rev-parse", "--show-toplevel"])).stdout.replace(/\r?\n$/, "")
  if (!isAbsolute(top)) throw new AtomicError("invalid_response", { operation: TOOL, sideEffectsPossible: false })
  const repository = await realpath(top)

  return {
    repository,
    async requireNewBranch(branch: string) {
      const ref = `refs/heads/${branch}`
      if ((await git(["check-ref-format", ref], 1)).exitCode !== 0) {
        throw new AtomicError("invalid_input", {
          operation: TOOL,
          sideEffectsPossible: false,
          message: "The target is not a valid Git branch name.",
        })
      }
      const head = await git(["symbolic-ref", "--quiet", "HEAD"], 1)
      const current = head.exitCode === 0 && head.stdout.trim() === ref
      if (current || (await git(["show-ref", "--verify", "--quiet", ref], 1)).exitCode === 0) {
        throw new AtomicError("invalid_input", {
          operation: TOOL,
          sideEffectsPossible: false,
          message: current ? "The target is the current Git branch." : "The target Git branch already exists.",
        })
      }
    },
  }
}

export async function runAtomicGitBridge(options: BridgeOptions, input: unknown) {
  const { policy, home, platform, signal } = options
  if (!policy.authorized || !policy.settings.enabled || !policy.settings.git_bridge.enabled) {
    throw new AtomicError("unauthorized", {
      operation: TOOL,
      sideEffectsPossible: false,
      message: "Enable Atomic and its Git bridge in user configuration.",
    })
  }
  const args = parseAtomicGitBridgeInput(input)
  const mutates = atomicOperationMutates(TOOL, args)
  if (mutates && platform === "win32") {
    throw new AtomicError("unsupported_platform", { operation: TOOL, sideEffectsPossible: false })
  }
  const { client, call } = await connectAtomic(options)
  if (mutates && client.compatibility !== "supported") {
    throw new AtomicError("version_unsupported", { operation: TOOL, sideEffectsPossible: false })
  }
  switch (args.operation) {
    case "preview":
      return client.gitImportPreview(call)
    case "import": {
      const preview = await client.gitImportPreview(call)
      return { preview, imported: await client.gitImport({ ...call, branch: preview.branch }) }
    }
    case "verify":
      return client.gitShimVerify(call)
    case "publish": {
      const git = await gitCheckout(options)
      await git.requireNewBranch(args.branch)
      const acquire = await createAtomicMutationLock({ home, repository: git.repository })
      const release = await acquire({ signal, timeoutMs: 5000 })
      try {
        const canonical = { cwd: git.repository, signal }
        await requireOwnedGitDraft(client, {
          ...canonical,
          home,
          view: args.view,
          ownerProbe: options.ownerProbe ?? processOwnerProbe,
        })
        await client.gitShimVerify(canonical)
        // Atomic 0.22.1 applies its own create-only ref transaction if a branch races this check.
        await git.requireNewBranch(args.branch)
        return await client.gitShimPublish({ ...canonical, ...args })
      } finally {
        release()
      }
    }
    default: {
      const unreachable: never = args
      return unreachable
    }
  }
}
