import { expect, test } from "bun:test"

import type { AtomicIntentDocument } from "./contracts"
import { applyIntentProjection, projectIntent, readIntentProjectionMarker } from "./intent-projection"

function intent(revision: string, tasks: readonly [string, string][]): AtomicIntentDocument {
  return {
    "@id": "urn:atomic:intent:PIMO-4",
    "@type": "Intent",
    status: "in_progress",
    title: "Scoped memory",
    revision_hash: revision,
    hasAcceptanceCriterion: [
      { text: "Personal memory stays reachable", acStatus: "met" },
      { text: "Vault facts appear once", acStatus: "unmet" },
    ],
    hasTask: tasks.map(([text, taskStatus]) => ({ text, taskStatus })),
  }
}

test("#given an intent document #when projected #then criteria, tasks and the checklist derive from it alone", () => {
  const projection = projectIntent(
    intent("r1", [
      ["Add memory_scope", "done"],
      ["Dedupe vault tier", "open"],
    ]),
  )

  expect(projection).toEqual({
    intentId: "PIMO-4",
    revision: "r1",
    title: "Scoped memory",
    status: "in_progress",
    criteria: [
      { text: "Personal memory stays reachable", done: true },
      { text: "Vault facts appear once", done: false },
    ],
    tasks: [
      { text: "Add memory_scope", done: true },
      { text: "Dedupe vault tier", done: false },
    ],
    checklist: { total: 2, completed: 1, remaining: 1, nextTaskLabel: "Dedupe vault tier" },
  })
})

test("#given a plan file #when the bound intent is projected twice at one revision and once at a new one #then the file is rewritten only on the new revision", () => {
  const plan = "# Plan\n\n## TODOs\n\n- [ ] 1. Hand-written task\n"
  const first = applyIntentProjection(plan, projectIntent(intent("r1", [["Add memory_scope", "open"]])))

  expect(first.startsWith(plan)).toBe(true)
  expect(readIntentProjectionMarker(first)).toEqual({ intentId: "PIMO-4", revision: "r1" })
  expect(first).toContain("- [ ] Add memory_scope")
  expect(applyIntentProjection(first, projectIntent(intent("r1", [["Add memory_scope", "done"]])))).toBe(first)

  const second = applyIntentProjection(first, projectIntent(intent("r2", [["Add memory_scope", "done"]])))

  expect(second.startsWith(plan)).toBe(true)
  expect(readIntentProjectionMarker(second)).toEqual({ intentId: "PIMO-4", revision: "r2" })
  expect(second).toContain("- [x] Add memory_scope")
  expect(second.split("<!-- /atomic-intent-projection -->")).toHaveLength(2)
  expect(second).not.toContain("- [ ] Add memory_scope")
})
