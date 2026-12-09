import { AtomicError, type AtomicClient } from "@oh-my-opencode/atomic-core"

const V023_CAPABILITIES = ["review", "review_from_to", "review_publish", "doctor_migrate_spans"] as const

export async function atomicCapabilityDetails(
  client: Pick<AtomicClient, "capabilityTable"> & Partial<Pick<AtomicClient, "supportsCapability">>,
  signal: AbortSignal,
): Promise<readonly string[]> {
  const expired = new Promise<never>((_, reject) => {
    const fail = () => reject(new AtomicError("timeout", { operation: "capability table", sideEffectsPossible: false }))
    if (signal.aborted) fail()
    else signal.addEventListener("abort", fail, { once: true })
  })
  try {
    const table = await Promise.race([client.capabilityTable(), expired])
    const entries = new Map<string, boolean>(table)
    const supportsCapability = client.supportsCapability
    if (supportsCapability !== undefined) {
      const missing = V023_CAPABILITIES.filter((name) => !entries.has(name))
      if (missing.length > 0) {
        const extra = await Promise.race([
          Promise.all(missing.map(async (name) => [name, (await supportsCapability(name)) === true] as const)),
          expired,
        ])
        for (const [name, supported] of extra) entries.set(name, supported)
      }
    }
    return [...entries.entries()].map(([name, supported]) => `Capability ${name}: ${supported}`)
  } catch (error) {
    return [`Capability table: unavailable (${error instanceof AtomicError ? error.code : "unexpected_error"})`]
  }
}
