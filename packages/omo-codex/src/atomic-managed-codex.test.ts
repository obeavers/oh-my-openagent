import { describe, expect, test } from "bun:test"
import { checkRecorder } from "../plugin/components/atomic/src/managed-codex"

const CWD = "/tmp/fixture-repo"
const PLUGIN_ROOT = "/tmp/codex-home/plugins/cache/sisyphuslabs/omo/local"
const BUNDLE = `${PLUGIN_ROOT}/components/atomic/dist/cli.js`

const BUNDLED_HOOKS = [
  ["sessionStart", "session-start", "session-start-preparing-atomic-session.json"],
  ["userPromptSubmit", "user-prompt-submit", "user-prompt-submit-preparing-atomic-context.json"],
  ["preToolUse", "pre-tool-use", "pre-tool-use-checking-atomic-tool-start.json"],
  ["postToolUse", "post-tool-use", "post-tool-use-checking-atomic-tool-result.json"],
  ["postCompact", "post-compact", "post-compact-preparing-atomic-context.json"],
  ["stop", "stop", "stop-checking-atomic-turn-finish.json"],
  ["sessionEnd", "session-end", "session-end-closing-atomic-session.json"],
] as const

function bundledInventory(
  hooks: readonly (readonly [string, string, string])[],
  extra: readonly Record<string, unknown>[] = [],
) {
  return {
    data: [
      {
        cwd: CWD,
        errors: [],
        hooks: [
          ...hooks.map(([eventName, verb, file]) => ({
            eventName,
            source: "plugin",
            handlerType: "command",
            command: `node "\${PLUGIN_ROOT}/components/atomic/dist/cli.js" hook ${verb}`,
            sourcePath: `${PLUGIN_ROOT}/hooks/${file}`,
            pluginId: "omo@sisyphuslabs",
            enabled: true,
            trustStatus: "trusted",
            matcher: null,
          })),
          ...extra,
        ],
      },
    ],
  }
}

describe("managed-codex checkRecorder", () => {
  test("#given all 7 bundled hooks including postCompact #when checking recorder #then accepts cwd and thread inventories", () => {
    const inventory = bundledInventory(BUNDLED_HOOKS)

    expect(() => checkRecorder(inventory, CWD, BUNDLE, false)).not.toThrow()
    expect(() => checkRecorder(inventory, CWD, BUNDLE, true)).not.toThrow()
  })

  test("#given postCompact and sessionEnd omitted from thread hooks #when requireOwn is true #then still accepts required hooks", () => {
    const requiredOnly = BUNDLED_HOOKS.filter(([eventName]) => eventName !== "postCompact" && eventName !== "sessionEnd")
    const inventory = bundledInventory(requiredOnly)

    expect(() => checkRecorder(inventory, CWD, BUNDLE, true)).not.toThrow()
  })

  test("#given an external atomic hook alongside bundled hooks #when checking recorder #then rejects external recorder", () => {
    const inventory = bundledInventory(BUNDLED_HOOKS, [
      {
        eventName: "postCompact",
        source: "plugin",
        handlerType: "command",
        command: "atomic hook post-compact",
        sourcePath: "/tmp/external/hooks/atomic-post-compact.json",
        pluginId: "external@atomic",
        enabled: true,
        trustStatus: "trusted",
        matcher: null,
      },
    ])

    expect(() => checkRecorder(inventory, CWD, BUNDLE, false)).toThrow(
      /external Atomic recorder is visible/,
    )
    expect(() => checkRecorder(inventory, CWD, BUNDLE, true)).toThrow(
      /external Atomic recorder is visible/,
    )
  })
})
