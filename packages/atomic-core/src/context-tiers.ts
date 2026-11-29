import type { AtomicIntentDocument, AtomicVaultCandidate } from "./contracts"

export const WORK_CONTRACT_CAP = 1200
const tierCaps = [WORK_CONTRACT_CAP, 3500, 2500] as const
const headings = ["Work contract", "Vault candidates", "Code neighborhood"] as const

export function renderWorkContract(intent: AtomicIntentDocument, parentTitle?: string): readonly string[] {
  const text = (value: string | undefined) => value?.replace(/<!--[\s\S]*?-->/g, "").trim() || undefined
  return [
    text(intent.title),
    parentTitle === undefined ? undefined : `Parent: ${parentTitle}`,
    text(intent.why),
    ...(intent.hasAcceptanceCriterion ?? [])
      .filter(({ acStatus }) => acStatus !== "met")
      .map((criterion) => text(criterion.text))
      .map((criterion) => (criterion === undefined ? undefined : `Criterion: ${criterion}`)),
    ...(intent.hasTask ?? [])
      .filter(({ taskStatus }) => taskStatus !== "done")
      .map((task) => text(task.text))
      .map((task) => (task === undefined ? undefined : `Task: ${task}`)),
  ].filter((line) => line !== undefined)
}

export function renderContextTiers(input: {
  readonly work: readonly string[]
  readonly candidates: readonly AtomicVaultCandidate[]
  readonly code: readonly string[]
  readonly budget: number
}) {
  const sections: string[] = []
  const selected: AtomicVaultCandidate[] = []
  let remaining = input.budget
  const tiers = [input.work, input.candidates, input.code] as const
  for (const index of [0, 1, 2] as const) {
    const heading = headings[index]
    const separator = sections.length === 0 ? "" : "\n\n"
    const cap = Math.min(remaining - separator.length, tierCaps[index])
    if (tiers[index].length === 0 || cap <= heading.length + 1) continue
    let section: string
    if (index === 1) {
      section = heading
      const seen = new Set<string>()
      for (const candidate of input.candidates) {
        const key = JSON.stringify([candidate.memory_id, candidate.revision_hash])
        if (seen.has(key)) continue
        const line = JSON.stringify(candidate)
        if (section.length + line.length + 1 > cap) break
        seen.add(key)
        section += `\n${line}`
        selected.push(candidate)
      }
      if (section === heading) continue
    } else {
      section = [heading, ...tiers[index]].join("\n").slice(0, cap).trimEnd()
    }
    sections.push(separator + section)
    remaining -= section.length + separator.length
  }
  return {
    reference: sections.join(""),
    selectedMemoryIds: selected.map(({ memory_id }) => memory_id),
  }
}
