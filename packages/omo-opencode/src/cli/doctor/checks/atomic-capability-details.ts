import { AtomicError, type AtomicClient } from "@oh-my-opencode/atomic-core"

export async function atomicCapabilityDetails(
  client: Pick<AtomicClient, "capabilityTable">,
  signal: AbortSignal,
): Promise<readonly string[]> {
  const expired = new Promise<never>((_, reject) => {
    const fail = () => reject(new AtomicError("timeout", { operation: "capability table", sideEffectsPossible: false }))
    if (signal.aborted) fail()
    else signal.addEventListener("abort", fail, { once: true })
  })
  try {
    const table = await Promise.race([client.capabilityTable(), expired])
    return table.map(([name, supported]) => `Capability ${name}: ${supported}`)
  } catch (error) {
    return [`Capability table: unavailable (${error instanceof AtomicError ? error.code : "unexpected_error"})`]
  }
}
