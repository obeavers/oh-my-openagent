import markdown from "../../../../atomic-core/assets/omo-atomic/SKILL.md" with { type: "text" }
import type { RuntimeSkillSourceEntry } from "../opencode-runtime-skills"

export const atomicSkill: RuntimeSkillSourceEntry = {
  name: "omo-atomic",
  description: "Work with Atomic version control and vault tools.",
  markdown,
}
