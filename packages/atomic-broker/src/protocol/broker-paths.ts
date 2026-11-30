import { createHash } from "node:crypto"
import { lstat, realpath } from "node:fs/promises"
import { isAbsolute, join, relative, resolve, sep, dirname, basename, parse } from "node:path"
import { AtomicError, atomicHome } from "@oh-my-opencode/atomic-core"
import { daemonEndpointPaths } from "@oh-my-opencode/daemon-core"
const inside = (base: string, path: string) => {
  const part = relative(base, path)
  return part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part)
}
const unsafe = () => new AtomicError("unsafe_path", { operation: "broker paths", sideEffectsPossible: false })
async function physical(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (e) {
    if (!(e instanceof Error && "code" in e && e.code === "ENOENT")) throw e
    return join(await physical(dirname(path)), basename(path))
  }
}
async function untrustedSymlink(path: string): Promise<boolean> {
  const uid = process.getuid?.()
  const { root } = parse(path)
  let current = root
  const parts = path.slice(root.length).split(sep).filter(Boolean)
  for (const [index, part] of parts.entries()) {
    current = join(current, part)
    let info
    try {
      info = await lstat(current)
    } catch (e) {
      if (e instanceof Error && "code" in e && e.code === "ENOENT") return false
      throw e
    }
    if (!info.isSymbolicLink()) continue
    if (index === parts.length - 1) return true
    if (uid !== undefined && info.uid !== 0 && info.uid !== uid) return true
  }
  return false
}
export async function brokerPaths(input: {
  repository: string
  binaryPath?: string
  sandboxRoot?: string
  profile?: string
  environment: Readonly<Record<string, string>>
}) {
  const env = input.environment,
    home = await realpath(atomicHome(env)),
    repository = await realpath(input.repository)
  const base = env.OMO_ATOMIC_BROKER_DIR ?? join(home, ".omo", "atomic-broker")
  if (!isAbsolute(base)) throw unsafe()
  const canonical = await physical(resolve(base))
  if (
    (await untrustedSymlink(resolve(base))) ||
    repository === home ||
    inside(canonical, repository) ||
    inside(repository, canonical)
  )
    throw unsafe()
  const identity = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"].map(
    (k) => env[k] ?? null,
  )
  const key = createHash("sha256")
    .update(
      JSON.stringify([
        repository,
        identity,
        input.binaryPath ?? "",
        ...(input.sandboxRoot !== undefined ? ["sandboxRoot", input.sandboxRoot] : []),
        ...(input.profile !== undefined ? ["profile", input.profile] : []),
      ]),
    )
    .digest("hex")
    .slice(0, 16)
  const dir = join(canonical, key)
  return {
    ...daemonEndpointPaths({ dir, basename: "broker", pipePrefix: "omo-atomic-broker" }),
    home,
    repository,
    sandboxRoot: input.sandboxRoot,
    key,
    journal: join(dir, "journal.ndjson"),
    inbox: join(dir, "inbox"),
    identity: join(dir, "broker.identity.json"),
  }
}
export type BrokerPaths = Awaited<ReturnType<typeof brokerPaths>>
