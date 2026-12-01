import { describe, expect, test } from "bun:test"
import { ATOMIC_WORKFLOW_CUE_OPEN_TAG, buildAtomicWorkflowCue } from "./workflow-cue"

describe("buildAtomicWorkflowCue", () => {
  test("#given an empty view or empty tool lists #when building the cue #then returns empty string", () => {
    // given / when
    const emptyView = buildAtomicWorkflowCue({
      harness: "opencode",
      view: "   ",
      readOnlyTools: ["atomic_vcs"],
      mutatingTools: [],
    })
    const emptyTools = buildAtomicWorkflowCue({
      harness: "senpi",
      view: "main",
      readOnlyTools: [],
      mutatingTools: [],
    })

    // then
    expect(emptyView).toBe("")
    expect(emptyTools).toBe("")
  })

  test("#given active view and tools #when building the cue #then emits XML sentinels, attributes, and deduplicated tool names", () => {
    // given
    const input = {
      harness: "opencode" as const,
      view: "main",
      readOnlyTools: ["atomic_vcs", "atomic_query", "atomic_vcs", "atomic_context"],
      mutatingTools: ["atomic_intent", "atomic_memory", "atomic_intent"],
    }

    // when
    const cue = buildAtomicWorkflowCue(input)

    // then
    expect(cue.startsWith(`${ATOMIC_WORKFLOW_CUE_OPEN_TAG} harness="opencode" view="main">`)).toBe(true)
    expect(cue.endsWith("</atomic-workflow>")).toBe(true)
    for (const toolName of ["atomic_vcs", "atomic_query", "atomic_context", "atomic_intent", "atomic_memory"]) {
      expect(cue.split(toolName)).toHaveLength(2)
    }
  })

  test("#given optional workspaceActive and gitDisplaced flags #when toggled #then conditionally adds lines", () => {
    // given
    const base = {
      harness: "codex" as const,
      view: "feature-view",
      readOnlyTools: ["atomic_vcs"],
      mutatingTools: ["atomic_intent"],
    }

    // when
    const baseline = buildAtomicWorkflowCue(base)
    const withWorkspace = buildAtomicWorkflowCue({ ...base, workspaceActive: true })
    const withGitDisplaced = buildAtomicWorkflowCue({ ...base, gitDisplaced: true })
    const withBoth = buildAtomicWorkflowCue({ ...base, workspaceActive: true, gitDisplaced: true })

    // then
    expect(withWorkspace).not.toBe(baseline)
    expect(withGitDisplaced).not.toBe(baseline)
    expect(withBoth).not.toBe(withWorkspace)
    expect(withBoth).not.toBe(withGitDisplaced)
    expect(withBoth.split("\n").length).toBe(baseline.split("\n").length + 2)
  })

  test("#given identical session inputs #when called repeatedly #then output is deterministic for prompt caching", () => {
    // given
    const input = {
      harness: "senpi" as const,
      view: "main",
      readOnlyTools: ["atomic_vcs", "atomic_query"],
      mutatingTools: ["atomic_intent", "atomic_workspace"],
      workspaceActive: true,
      gitDisplaced: false,
    }

    // when
    const first = buildAtomicWorkflowCue(input)
    const second = buildAtomicWorkflowCue(input)

    // then
    expect(first).toBe(second)
  })
})
