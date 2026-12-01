import { expect, test } from "bun:test"
import { OmoAtomicSettingsSchema } from "../../../../../omo-config-core/src/index"
import { codexBackendInvocation, codexRecordingState } from "./runtime-probe"

test("#given the unbundled component source #when the broker daemon is requested #then it launches the bundled Atomic CLI", async () => {
  // given
  const policy = { settings: OmoAtomicSettingsSchema.parse({ enabled: true }), authorized: true, diagnostics: [] }
  const launched: string[][] = []
  const invocation = codexBackendInvocation(async (options) => {
    launched.push([...(options.daemon?.args ?? [])])
    throw new Error("fixture stops before connecting")
  })

  // when
  await invocation.get("/fixture", policy).catch(() => undefined)

  // then
  expect(launched).toHaveLength(1)
  expect(launched[0]?.[0]?.replaceAll("\\", "/")).toEndWith("/components/atomic/dist/cli.js")
  expect(launched[0]?.slice(1, 3)).toEqual(["broker", "daemon"])
})

test("#given Codex recording owner settings #when resolving interactive recording state #then explicit omo opts in unless native codex hooks exist", () => {
  // given
  const disabled = {
    settings: OmoAtomicSettingsSchema.parse({ enabled: true, recording: { enabled: false } }),
    authorized: true,
    diagnostics: [],
  }
  const auto = {
    settings: OmoAtomicSettingsSchema.parse({ enabled: true, recording: { enabled: true, owner: "auto" } }),
    authorized: true,
    diagnostics: [],
  }
  const omo = {
    settings: OmoAtomicSettingsSchema.parse({ enabled: true, recording: { enabled: true, owner: "omo" } }),
    authorized: true,
    diagnostics: [],
  }

  const external = {
    settings: OmoAtomicSettingsSchema.parse({ enabled: true, recording: { enabled: true, owner: "external" } }),
    authorized: true,
    diagnostics: [],
  }

  // when / then
  expect(codexRecordingState(disabled)).toBe("disabled")
  expect(codexRecordingState(external)).toBe("external")
  expect(codexRecordingState(auto)).toBe("recording_owner_unknown")
  expect(codexRecordingState(omo, [])).toBe("omo")
  expect(codexRecordingState(omo, ["codex"])).toBe("recording_owner_conflict")
})

test("#given runtime constraints on Codex recording #when resolving recording state #then win32, missing identity, and direct mode report unavailable while external stays external", () => {
  // given
  const omo = {
    settings: OmoAtomicSettingsSchema.parse({ enabled: true, recording: { enabled: true, owner: "omo" } }),
    authorized: true,
    diagnostics: [],
  }
  const external = {
    settings: OmoAtomicSettingsSchema.parse({ enabled: true, recording: { enabled: true, owner: "external" } }),
    authorized: true,
    diagnostics: [],
  }
  const readyBroker = {
    platform: "darwin" as const,
    capabilities: { recording: true },
    identity: "present" as const,
    backendMode: "broker" as const,
    hasRecordingPort: true,
  }

  // when / then
  expect(codexRecordingState(omo, [], readyBroker)).toBe("omo")
  expect(codexRecordingState(omo, [], { ...readyBroker, platform: "win32" })).toBe("unavailable")
  expect(codexRecordingState(omo, [], { ...readyBroker, capabilities: { recording: false } })).toBe("unavailable")
  expect(codexRecordingState(omo, [], { ...readyBroker, identity: "missing" })).toBe("unavailable")
  expect(codexRecordingState(omo, [], { ...readyBroker, backendMode: "direct" })).toBe("unavailable")
  expect(codexRecordingState(omo, [], { ...readyBroker, hasRecordingPort: false })).toBe("unavailable")
  expect(codexRecordingState(external, [], { ...readyBroker, backendMode: "direct", identity: "missing" })).toBe(
    "external",
  )
})
