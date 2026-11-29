import type { OmoAtomicSettings } from "@oh-my-opencode/omo-config-core"
export function resolveAtomicBrokerMode(input: {
  settings: OmoAtomicSettings
  platform: NodeJS.Platform
}): "direct" | "broker" {
  if (input.platform === "win32") return "direct"
  return "broker"
}
