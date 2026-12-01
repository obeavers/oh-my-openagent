import { randomBytes } from "node:crypto"

const scope = ":atomic:"
const legacyRemediateScope = ":remediate:"

export function atomicAllocationOwner(lead: string, token = randomBytes(16).toString("hex")): string {
  return `${lead}${scope}${token}`
}

export function ownsAtomicTaskWorkspace(lead: string, owner: string): boolean {
  if (owner === lead) return true
  const prefix = `${lead}${scope}`
  if (owner.startsWith(prefix) && /^[0-9a-f]{32}$/.test(owner.slice(prefix.length))) return true
  const legacyPrefix = `${lead}${legacyRemediateScope}`
  return (
    owner.startsWith(legacyPrefix) &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(owner.slice(legacyPrefix.length))
  )
}
