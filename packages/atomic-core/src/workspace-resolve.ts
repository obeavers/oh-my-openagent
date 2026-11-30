import { lstat, realpath } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { AtomicSandboxMarker } from "./repository-locator"
import { atomicEnvironment } from "./environment"
import { createCliTransport } from "./transport"
import { processOwnerProbe } from "@oh-my-opencode/isolation-core/process-identity"
import { createAtomicClient, readAtomicVersion, type AtomicClient } from "./client"
import { resolveAtomicExecutable } from "./executable"
import { spawnAtomicProcess } from "./process"
import { AtomicWorkspaceDescriptorSchema, workspaceId } from "./workspace-descriptor"
import { verifiedSandbox, workspaceOwner } from "./workspace-owner"
import { absent, contains, digest, directory, matchesSandboxLayout, sandboxCwd, sandboxParent } from "./workspace-paths"
import { readWorkspaceFile } from "./workspace-store"

async function markedCheckout(cwd: string): Promise<string | undefined> {
  for (let at = cwd; ; at = dirname(at)) {
    if (matchesSandboxLayout(at)) return at
    try {
      await lstat(join(at, ".atomic-sandbox"))
      return at
    } catch (error) {
      if (!absent(error)) throw error
    }
    if (dirname(at) === at) return undefined
  }
}

async function defaultClient(home: string, cwd: string, env: NodeJS.ProcessEnv = process.env) {
  const environment = atomicEnvironment({ ...env, HOME: home, USERPROFILE: home })
  const executable = await resolveAtomicExecutable({
    cwd,
    platform: process.platform,
    binaryPath: undefined,
    pathValue: environment.PATH ?? environment.Path,
  })
  if (!executable) return
  const binding = { executable, environment, spawn: spawnAtomicProcess }
  const transport = createCliTransport(binding)
  return createAtomicClient({ ...binding, transport, version: await readAtomicVersion(transport, { cwd }) })
}

/** Resolve only registered workspaces. A sandbox-looking miss must not bind as an independent checkout. */
export async function locateRegisteredAtomicWorkspace(input: {
  readonly home: string
  readonly cwd: string
  readonly sandboxRoot?: string
}) {
  let sandbox = true
  const notRegistered = () => ({ kind: "not_registered" as const, sandbox })
  try {
    const home = await realpath(input.home)
    const cwd = await realpath(input.cwd)
    const atomic = join(home, ".omo", "atomic")
    const sandboxDir = await markedCheckout(cwd)
    if (!sandboxDir) {
      sandbox =
        contains(join(atomic, "wt"), cwd) ||
        (input.sandboxRoot !== undefined && contains(resolve(input.sandboxRoot), cwd)) ||
        (cwd !== resolve(input.cwd) && (await markedCheckout(resolve(input.cwd))) !== undefined)
      return notRegistered()
    }
    const id = basename(dirname(sandboxDir))
    if (!workspaceId.safeParse(id).success || basename(sandboxDir) !== "tree") return notRegistered()
    const sandboxes = dirname(dirname(sandboxDir))
    const key = basename(sandboxes)
    const worktrees = dirname(sandboxes)
    await directory(sandboxDir)
    const marker = AtomicSandboxMarker.parse(JSON.parse(await readWorkspaceFile(join(sandboxDir, ".atomic-sandbox"))))
    const repository = await realpath(marker.canonical)
    const expectedWorktrees = await sandboxParent(home, repository, input.sandboxRoot)
    if (
      marker.view !== id ||
      marker.canonical !== repository ||
      digest(repository) !== key ||
      worktrees !== expectedWorktrees ||
      repository === home ||
      contains(repository, atomic) ||
      contains(atomic, repository)
    )
      return notRegistered()
    const state = join(atomic, "state", key)
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined
    for (const path of [atomic, worktrees, sandboxes, dirname(state), state]) {
      if (!(await directory(path))) return notRegistered()
      // Windows has no POSIX owner or mode bits; its profile ACLs guard these directories.
      if (uid === undefined) continue
      const info = await lstat(path)
      if (info.uid !== uid || (info.mode & 0o022) !== 0) return notRegistered()
    }
    const descriptor = AtomicWorkspaceDescriptorSchema.parse(
      JSON.parse(await readWorkspaceFile(join(state, `${id}.json`))),
    )
    if (
      descriptor.workspace_id !== id ||
      descriptor.view !== id ||
      descriptor.source_view === id ||
      descriptor.target_view === id ||
      descriptor.repository_root !== repository ||
      descriptor.base_dir !== dirname(sandboxDir) ||
      descriptor.sandbox_dir !== sandboxDir ||
      descriptor.phase === "cleaned" ||
      descriptor.phase === "cleanup_pending"
    )
      return notRegistered()
    sandboxCwd(sandboxDir, descriptor.relative_cwd)
    const owner = await workspaceOwner(descriptor, processOwnerProbe)
    if (owner !== "live" && owner !== "dead") return notRegistered()
    return { kind: "registered" as const, descriptor, cwd, home }
  } catch (error) {
    if (error instanceof Error) return notRegistered()
    throw error
  }
}

export async function resolveAtomicWorkspaceForCwd(input: {
  readonly home: string
  readonly cwd: string
  readonly sandboxRoot?: string
  readonly client?: AtomicClient
  readonly env?: NodeJS.ProcessEnv
}) {
  const result = await locateRegisteredAtomicWorkspace(input)
  if (result.kind !== "registered") return result
  const { home, cwd, descriptor } = result
  const notRegistered = () => ({ kind: "not_registered" as const, sandbox: true })
  try {
    const client = input.client ?? (await defaultClient(home, cwd, input.env))
    if (!client) return notRegistered()
    const status = await verifiedSandbox(client, descriptor)
    return { kind: "registered" as const, descriptor, status }
  } catch (error) {
    if (error instanceof Error) return notRegistered()
    throw error
  }
}
