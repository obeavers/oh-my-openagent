import { realpath } from "node:fs/promises"
import { dirname, join } from "node:path"
import { inAtomicCapabilitySandbox } from "./capability-sandbox"
import type { AtomicProcessBinding } from "./client"
import {
  AtomicFileSnapshotSchema,
  type AtomicHookAgent,
  type AtomicHookVerb,
  parseAtomicCliDiagnostic,
} from "./contracts"
import type { AtomicSpawn } from "./process"
import type { AtomicVersion } from "./contracts/version"

const helpProbes = {
  insert_exact: ["insert change", "<CHANGES>...", "--to-view", "--deps=false"],
  insert_allow_conflicts: ["insert change", "<CHANGES>...", "--to-view", "--deps=false", "--allow-conflicts"],
  conflicts_short: ["conflicts", "--short"],
  delegation: ["identity grant new", "--request", "--can", "--expires"],
  query_plan: ["query plan", "--json"],
  query_enrich: ["query enrich", "--change", "<FULL_HASH>"],
  query_validate: ["query validate", "--profile", "--format", "publication"],
  query_ask: ["query ask", "--json"],
  vault_candidates_only: ["vault context", "--candidates-only", "--json"],
  insert_view: ["insert view", "--to-view"],
  sandbox_create: ["sandbox create", "--dest", "--from"],
  remote_sandbox: ["sandbox open", "<VIEW>", "--acting-as", "--ttl", "--capability"],
  oci_stage: ["sandbox stage", "<VIEW>", "--out", "--base"],
  view_delete: ["view delete", "-f"],
  sandbox_view_release: ["view switch"],
  lifecycle_begin: [
    "agent lifecycle begin",
    "--owner",
    "--session",
    "--executor",
    "--view",
    "--workdir",
    "--work-item",
    "--ttl-seconds",
    "--json",
  ],
  lifecycle_renew: ["agent lifecycle renew", "--run-id", "--ttl-seconds", "--json"],
  lifecycle_end: ["agent lifecycle end", "--run-id", "--json"],
  lifecycle_resume: ["agent lifecycle resume", "--run-id", "--ttl-seconds", "--json"],
  lifecycle_abandon: ["agent lifecycle abandon", "--run-id", "--json"],
  vault_sync: ["vault sync"],
  memory_new: ["memory new", "--kind", "--text", "--json"],
  memory_attest: ["memory attest", "<ID>"],
  intent_new: ["intent new", "--kind"],
  intent_delete: ["intent delete", "--force", "--json"],
  intent_link: ["intent link", "--goal", "<ID>"],
  intent_update: ["intent update", "--status"],
  intent_update_body: ["intent update", "--body-stdin", "--informed-by"],
  intent_update_body_force: ["intent update", "--body-stdin", "--force"],
  intent_attest: ["intent attest", "<ID>"],
  vault_goal_start: ["vault goal start", "--name", "--intent"],
  git_import: ["git import", "--branch", "--dry-run"],
  git_shim_reconcile: ["git shim reconcile"],
  git_shim_publish: ["git shim publish", "--branch", "<VIEW>"],
  add_files: ["add", "[FILES]..."],
  restore_files: ["restore", "[FILES]..."],
  op_undo: ["op undo", "--json"],
  op_restore: ["op restore", "<ID_OR_PREFIX>", "--json"],
  view_switch_force: ["view switch", "--force"],
  session_fork: ["session fork", "--at-turn", "--child"],
} as const

const capabilityNames = [
  "insert_exact",
  "conflicts_short",
  "explicit_files_v1_opencode",
  "explicit_files_v1_pi",
  "delegation",
  "reactor",
  "query_plan",
  "query_validate",
  "vault_candidates_only",
  "remote_sandbox",
  "oci_stage",
] as const

type DiagnosticCapability = (typeof capabilityNames)[number]
type HookCapability = `hook:${AtomicHookAgent}:${AtomicHookVerb<AtomicHookAgent>}`
export type AtomicCapability = keyof typeof helpProbes | DiagnosticCapability | HookCapability
type CapabilityTable = ReadonlyArray<readonly [DiagnosticCapability, boolean]>
type ProbeResult = boolean | undefined
type CachedProbe = { readonly promise: Promise<ProbeResult>; expiresAt?: number }

const DEFAULT_NEGATIVE_CACHE_TTL_MS = 30_000
const resultsBySpawn = new WeakMap<AtomicSpawn, Map<string, CachedProbe>>()

function probeCache(spawn: AtomicSpawn): Map<string, CachedProbe> {
  const existing = resultsBySpawn.get(spawn)
  if (existing !== undefined) return existing
  const created = new Map<string, CachedProbe>()
  resultsBySpawn.set(spawn, created)
  return created
}

function usageMatches(stdout: string, path: string): boolean {
  return stdout
    .split(/\r?\n/)
    .some((line) => line === `usage: atomic ${path}` || line.startsWith(`usage: atomic ${path} `))
}

function hasMarker(stdout: string, marker: string): boolean {
  if (!marker.startsWith("-") || marker.includes("=")) return stdout.includes(marker)
  return stdout.split(/\r?\n/).some((line) => /^\s+-/.test(line) && line.split(/[\s,]+/).includes(marker))
}

function snapshotRecognized(stdout: string, stderr: string, exitCode: number, cwd: string): boolean {
  if (exitCode === 128 && stderr.split(/\r?\n/).includes(`✗ Internal error: Repository not found: ${cwd}`)) {
    // The direct verb reached the snapshot handler. There is intentionally no initialized repo.
    return true
  }
  if (exitCode !== 0) return false
  try {
    return AtomicFileSnapshotSchema.safeParse(JSON.parse(stdout)).success
  } catch (error) {
    if (error instanceof SyntaxError) return false
    throw error
  }
}

function hasHelpProbe(name: AtomicCapability): name is keyof typeof helpProbes {
  return Object.hasOwn(helpProbes, name)
}

async function companionDaemon(executable: string): Promise<string | undefined> {
  try {
    const directory = dirname(await realpath(executable))
    const daemon = await realpath(
      join(directory, executable.toLowerCase().endsWith(".exe") ? "atomicd.exe" : "atomicd"),
    )
    return dirname(daemon) === directory ? daemon : undefined
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
    throw error
  }
}

export function createAtomicCapabilityProbe(
  binding: AtomicProcessBinding,
  version: AtomicVersion,
  options?: { readonly now?: () => number; readonly negativeTtlMs?: number },
) {
  const now = options?.now ?? (() => Date.now())
  const negativeTtlMs = options?.negativeTtlMs ?? DEFAULT_NEGATIVE_CACHE_TTL_MS
  async function probe(name: AtomicCapability): Promise<ProbeResult> {
    return inAtomicCapabilitySandbox(binding.environment, async (cwd, environment) => {
      const spawn = (args: readonly string[], stdin?: string, executable = binding.executable) =>
        binding.spawn({ executable, cwd, environment, args, stdin, timeoutMs: 1000, outputLimitBytes: 64 * 1024 })

      if (name === "reactor") {
        const executable = await companionDaemon(binding.executable)
        if (executable === undefined) return false
        const outcome = await spawn(["--version"], undefined, executable)
        return (
          outcome.kind === "exited" && outcome.exitCode === 0 && outcome.stdout.trim() === `atomicd ${version.text}`
        )
      }
      if (name === "explicit_files_v1_opencode" || name === "explicit_files_v1_pi") {
        const agent = name === "explicit_files_v1_opencode" ? "opencode" : "pi"
        const args = ["agent", "hooks", agent, "file-snapshot"]
        const outcome = await spawn(args, JSON.stringify({ cwd, session_id: "omo-capability-probe" }))
        if (outcome.kind !== "exited") return undefined
        return snapshotRecognized(outcome.stdout, outcome.stderr, outcome.exitCode, cwd)
      }
      if (name.startsWith("hook:")) {
        const [, agent, verb] = name.split(":")
        if (agent === undefined || verb === undefined) return false
        const outcome = await spawn(["agent", "hooks", agent, verb, "--foreground"], "{}")
        if (outcome.kind !== "exited") return undefined
        return (
          outcome.exitCode === 0 &&
          outcome.stdout.trim() === "" &&
          outcome.stderr.includes("hooks: no Atomic repository for")
        )
      }

      if (!hasHelpProbe(name)) return false
      const [path, ...markers] = helpProbes[name]
      const outcome = await spawn([...path.split(" "), "--help"])
      if (outcome.kind !== "exited" || outcome.exitCode !== 0) return undefined
      if (parseAtomicCliDiagnostic(outcome.stderr)?.form === "usage") return undefined
      if (!usageMatches(outcome.stdout, path) || !markers.every((marker) => hasMarker(outcome.stdout, marker))) {
        return false
      }
      if (name !== "remote_sandbox") return true
      const materialize = await spawn(["sandbox", "materialize", "--help"])
      if (materialize.kind !== "exited" || materialize.exitCode !== 0) return undefined
      return usageMatches(materialize.stdout, "sandbox materialize") && hasMarker(materialize.stdout, "--prefix")
    })
  }

  function supports(name: AtomicCapability): Promise<ProbeResult> {
    const results = probeCache(binding.spawn)
    const key = JSON.stringify([binding.executable, version.text, name])
    const cached = results.get(key)
    if (cached !== undefined && (cached.expiresAt === undefined || cached.expiresAt > now())) return cached.promise
    const entry: CachedProbe = {
      promise: probe(name).then(
        (result) => {
          if (result !== true && results.get(key) === entry) {
            entry.expiresAt = now() + negativeTtlMs
          }
          return result
        },
        (error: unknown) => {
          if (results.get(key) === entry) results.delete(key)
          throw error
        },
      ),
    }
    results.set(key, entry)
    return entry.promise
  }

  async function table(): Promise<CapabilityTable> {
    return Promise.all(capabilityNames.map(async (name) => [name, (await supports(name)) === true] as const))
  }

  return { supports, table }
}
