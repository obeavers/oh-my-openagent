import type { AtomicClient } from "@oh-my-opencode/atomic-core"

export async function atomicCapabilityDetails(client: AtomicClient): Promise<readonly string[]> {
  return (await client.capabilityTable()).map(([name, supported]) => `Capability ${name}: ${supported}`)
}
