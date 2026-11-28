import { randomBytes } from "node:crypto"

const scope = ":atomic:"

export function atomicAllocationOwner(lead: string, token = randomBytes(16).toString("hex")): string {
  return `${lead}${scope}${token}`
}

export function ownsAtomicTaskWorkspace(lead: string, owner: string): boolean {
  if (owner === lead) return true
  const prefix = `${lead}${scope}`
  return owner.startsWith(prefix) && /^[0-9a-f]{32}$/.test(owner.slice(prefix.length))
}
