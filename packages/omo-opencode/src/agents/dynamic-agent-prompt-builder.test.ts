/// <reference types="bun-types" />

import { describe, expect, it } from "bun:test"
import {
  buildAtomicToolsSection,
  buildCategorySkillsDelegationGuide,
  buildNonClaudePlannerSection,
  buildParallelDelegationSection,
  buildToolSelectionTable,
  buildUltraworkSection,
  categorizeTools,
  type AvailableAgent,
  type AvailableCategory,
  type AvailableSkill,
} from "./dynamic-agent-prompt-builder"

describe("buildCategorySkillsDelegationGuide", () => {
  it("returns empty output only when both inputs are empty", () => {
    expect(buildCategorySkillsDelegationGuide([], [])).toBe("")
  })

  it("propagates category metadata and skill source branches", () => {
    const categories: AvailableCategory[] = [
      { name: "SENTINEL_CATEGORY_A", description: "SENTINEL_CATEGORY_DESCRIPTION_A" },
      { name: "SENTINEL_CATEGORY_B", description: "SENTINEL_CATEGORY_DESCRIPTION_B" },
    ]
    const skills: AvailableSkill[] = [
      { name: "SENTINEL_PLUGIN_SKILL", description: "unused", location: "plugin" },
      { name: "SENTINEL_USER_SKILL", description: "unused", location: "user" },
      { name: "SENTINEL_PROJECT_SKILL", description: "unused", location: "project" },
    ]

    const result = buildCategorySkillsDelegationGuide(categories, skills)

    for (const category of categories) {
      expect(result).toContain(category.name)
      expect(result).toContain(category.description)
    }
    expect(result).toContain("SENTINEL_PLUGIN_SKILL")
    expect(result).toContain("SENTINEL_USER_SKILL (user)")
    expect(result).toContain("SENTINEL_PROJECT_SKILL (project)")
  })
})

describe("buildUltraworkSection", () => {
  it("propagates category, skill, and agent inputs through their rendering branches", () => {
    const categories: AvailableCategory[] = [
      { name: "SENTINEL_CATEGORY", description: "SENTINEL_CATEGORY_DESCRIPTION" },
    ]
    const skills: AvailableSkill[] = [
      { name: "SENTINEL_PLUGIN_SKILL", description: "SENTINEL_PLUGIN_DESCRIPTION", location: "plugin" },
      { name: "SENTINEL_USER_SKILL", description: "SENTINEL_USER_DESCRIPTION", location: "user" },
    ]
    const agents: AvailableAgent[] = [
      {
        name: "SENTINEL_AGENT",
        description: "SENTINEL_AGENT_DESCRIPTION",
        metadata: { category: "utility", cost: "CHEAP", triggers: [] },
      },
    ]

    const result = buildUltraworkSection(agents, categories, skills)

    for (const value of [
      categories[0]?.name,
      categories[0]?.description,
      skills[0]?.name,
      skills[0]?.description,
      skills[1]?.name,
      skills[1]?.description,
      agents[0]?.name,
      agents[0]?.description,
    ]) {
      expect(result).toContain(value ?? "unreachable-sentinel")
    }
  })
})

describe("buildParallelDelegationSection", () => {
  const deepCategory: AvailableCategory = { name: "deep-low", description: "SENTINEL_DEEP" }
  const highCategory: AvailableCategory = { name: "unspecified-high", description: "SENTINEL_HIGH" }
  const otherCategory: AvailableCategory = { name: "quick", description: "SENTINEL_QUICK" }

  it("enables only the non-Claude delegation-category branches", () => {
    const deepResult = buildParallelDelegationSection("google/gemini-3.1-pro", [deepCategory])
    const highResult = buildParallelDelegationSection("openai/gpt-5.4", [highCategory])

    const claudeResult = buildParallelDelegationSection("anthropic/CLAUDE-opus-4-7", [deepCategory])
    const unrelatedCategoryResult = buildParallelDelegationSection("openai/gpt-5.4", [otherCategory])

    expect(deepResult).toBe(highResult)
    expect(deepResult).not.toBe(claudeResult)
    expect(deepResult).not.toBe(unrelatedCategoryResult)
    expect(claudeResult).toBe("")
    expect(unrelatedCategoryResult).toBe("")
  })
})

describe("buildNonClaudePlannerSection", () => {
  it("selects the planner branch from the model family", () => {
    const geminiResult = buildNonClaudePlannerSection("google/gemini-3.1-pro")
    const gptResult = buildNonClaudePlannerSection("openai/gpt-5.4")

    const claudeResult = buildNonClaudePlannerSection("anthropic/CLAUDE-sonnet-4-6")

    expect(geminiResult).toBe(gptResult)
    expect(geminiResult).not.toBe(claudeResult)
    expect(claudeResult).toBe("")
  })
})

describe("categorizeTools and buildAtomicToolsSection", () => {
  it("#given atomic tool names #when categorized #then assigns category atomic while preserving non-atomic categories", () => {
    // given
    const names = [
      "grep",
      "glob",
      "lsp_diagnostics",
      "session_list",
      "skill",
      "atomic_vcs",
      "atomic_query",
      "atomic_context",
      "atomic_intent",
      "atomic_memory",
      "atomic_workspace",
      "atomic_op",
      "atomic_git_bridge",
      "custom_tool",
    ]

    // when
    const categorized = categorizeTools(names)

    // then
    expect(categorized).toEqual([
      { name: "grep", category: "search" },
      { name: "glob", category: "search" },
      { name: "lsp_diagnostics", category: "lsp" },
      { name: "session_list", category: "session" },
      { name: "skill", category: "command" },
      { name: "atomic_vcs", category: "atomic" },
      { name: "atomic_query", category: "atomic" },
      { name: "atomic_context", category: "atomic" },
      { name: "atomic_intent", category: "atomic" },
      { name: "atomic_memory", category: "atomic" },
      { name: "atomic_workspace", category: "atomic" },
      { name: "atomic_op", category: "atomic" },
      { name: "atomic_git_bridge", category: "atomic" },
      { name: "custom_tool", category: "other" },
    ])
  })

  it("#given no atomic tools #when building atomic section or selection table #then emits zero atomic delta", () => {
    // given
    const nonAtomicTools = categorizeTools(["grep", "glob", "lsp_symbols"])

    // when
    const atomicSection = buildAtomicToolsSection(nonAtomicTools)
    const table = buildToolSelectionTable([], nonAtomicTools)

    // then
    expect(atomicSection).toBe("")
    expect(table).not.toContain("atomic_")
  })

  it("#given atomic tools in availableTools #when building tool selection table #then propagates exact atomic tool names", () => {
    // given
    const tools = categorizeTools(["grep", "glob", "atomic_vcs", "atomic_query", "atomic_intent", "atomic_workspace"])

    // when
    const table = buildToolSelectionTable([], tools)

    // then
    for (const toolName of ["atomic_vcs", "atomic_query", "atomic_intent", "atomic_workspace"]) {
      expect(table).toContain(`\`${toolName}\``)
    }
  })
})
