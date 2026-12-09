import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createAtomicClient, readAtomicVersion } from "@oh-my-opencode/atomic-core"
import type { OmoAtomicBrokerTransport } from "@oh-my-opencode/omo-config-core"
import {
  cliCapture,
  exited,
  fakeLibatomic,
  libatomicRuntime,
  planReply,
  replayCli,
  statusReply,
  temporaryRoot,
  vaultContextReply,
} from "../__fixtures__/transport-replay"
import { selectAtomicTransport } from "./select-transport"
import { inspectAtomicTransport } from "./transport-prerequisite"

const ROUTING_FAILURE =
  "✗ Internal error: reactor service routing failed: failed to start the atomic daemon (atomicd): No such file or directory (os error 2)\n\nHint: This appears to be a bug.\n"
const HOST = { platform: "linux", arch: process.arch, nodeApiVersion: 9, uid: 4242 } as const
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function healthyLibatomic(
  overrides: { status?: () => Uint8Array; plan?: () => Uint8Array; vault?: () => Uint8Array } = {},
) {
  return fakeLibatomic((_request, method) => {
    if (method.endsWith("/Status")) {
      return overrides.status ? overrides.status() : statusReply(cliCapture("status-json.txt"))
    }
    if (method.endsWith("/GetVaultContext")) {
      return overrides.vault ? overrides.vault() : vaultContextReply(cliCapture("vault-context-json.txt"))
    }
    return overrides.plan ? overrides.plan() : planReply(cliCapture("query-plan.json"))
  })
}

function layout(options: { atomicd?: boolean; libatomic?: Record<string, unknown> | false } = {}) {
  const base = temporaryRoot("select-")
  roots.push(base)
  const repository = join(base, "repo")
  const runtime = join(base, "runtime")
  mkdirSync(join(repository, ".atomic"), { recursive: true })
  mkdirSync(runtime)
  const executable =
    options.libatomic === false
      ? join(runtime, "atomic")
      : libatomicRuntime(runtime, { platform: HOST.platform, ...options.libatomic })
  writeFileSync(executable, "", { mode: 0o700 })
  if (options.atomicd === true) writeFileSync(join(runtime, "atomicd"), "", { mode: 0o700 })
  return { repository, runtime, executable, pathValue: runtime }
}

async function select(
  requested: OmoAtomicBrokerTransport,
  paths: ReturnType<typeof layout>,
  replay: ReturnType<typeof replayCli>,
  addon?: ReturnType<typeof fakeLibatomic>["addon"] | Error,
) {
  const binding = { executable: paths.executable, environment: { PATH: paths.pathValue }, spawn: replay.spawn }
  const version = await readAtomicVersion(binding, { cwd: paths.repository })
  replay.requests.length = 0
  const selected = await selectAtomicTransport({
    requested,
    binding,
    version,
    repository: paths.repository,
    host: HOST,
    dlopen: (module) => {
      if (addon instanceof Error) throw addon
      module.exports = addon
    },
  })
  const client = createAtomicClient({ executable: paths.executable, version, transport: selected.transport })
  return { ...selected, client }
}

const routed = (request: { environment: Readonly<Record<string, string>> }) =>
  request.environment["ATOMIC_SERVICE"] === "reactor"

describe("transport selection", () => {
  test("#given the default transport #when selected #then the CLI transport is used without any probe", async () => {
    // given
    const replay = replayCli()

    // when
    const { transport, selection } = await select("cli", layout({ atomicd: true }), replay)

    // then
    expect(transport.kind).toBe("cli")
    expect(selection()).toEqual({ requested: "cli", active: "cli" })
    expect(replay.requests).toEqual([])
  })

  test("#given reactor is requested without atomicd #when selected #then the CLI transport stays and no command is routed to the service", async () => {
    // given
    const replay = replayCli()

    // when
    const { transport, selection } = await select("reactor", layout(), replay)

    // then
    expect(transport.kind).toBe("cli")
    expect(selection()).toMatchObject({ requested: "reactor", active: "cli" })
    expect(selection().reason).toStartWith("atomicd is not installed: ")
    expect(replay.requests.filter(routed)).toEqual([])
  })

  test("#given reactor is requested and the service answers the repository and provenance reads like the CLI #when selected #then every later command is routed to the service", async () => {
    // given
    const paths = layout({ atomicd: true })
    const replay = replayCli()

    // when
    const { transport, selection, client } = await select("reactor", paths, replay)
    replay.requests.length = 0
    await client.viewList({ cwd: paths.repository })

    // then
    const environment = { ATOMIC_SERVICE: "reactor", ATOMIC_DAEMON_BIN: join(paths.runtime, "atomicd") }
    expect(transport.kind).toBe("reactor")
    expect(selection()).toEqual({
      requested: "reactor",
      active: "reactor",
      detail: `atomicd at ${join(paths.runtime, "atomicd")}`,
      environment,
    })
    expect(replay.requests.map((request) => request.environment)).toEqual([{ PATH: paths.pathValue, ...environment }])
  })

  test.each([
    [
      "status cannot start the service",
      "status",
      () => exited("", 128, ROUTING_FAILURE),
      "reactor service routing failed",
    ],
    [
      "status reports another view",
      "status",
      () => exited(cliCapture("status-json.txt").replace("lingering-forest-6f46", "another-view")),
      "answered status and the provenance summary differently",
    ],
    [
      "provenance read fails although status answers",
      "agent",
      () =>
        exited("", 128, "✗ Internal error: provenance journal unavailable: the atomic daemon could not be started\n"),
      "did not answer status and the provenance summary: command_failed: ✗ Internal error: provenance journal unavailable",
    ],
    [
      "provenance read reports other authorship",
      "agent",
      () => exited(cliCapture("agent-attest-pending.txt").replace("50%", "100%")),
      "answered status and the provenance summary differently",
    ],
  ])(
    "#given reactor is requested and the routed %s #when selected #then the CLI transport stays with that reason and nothing else is routed",
    async (_name, command, outcome, reason) => {
      // given
      const paths = layout({ atomicd: true })
      const replay = replayCli((request) => (routed(request) && request.args[0] === command ? outcome() : undefined))

      // when
      const { transport, selection, client } = await select("reactor", paths, replay)
      replay.requests.length = 0
      await client.status({ cwd: paths.repository })

      // then
      expect(transport.kind).toBe("cli")
      expect(selection()).toMatchObject({ requested: "reactor", active: "cli" })
      expect(selection().reason).toContain(reason)
      expect(selection().reason).not.toContain("\n")
      expect(replay.requests.filter(routed)).toEqual([])
    },
  )

  test("#given napi is requested and libatomic answers status, query plan, and vault context like the CLI #when selected #then hot paths leave the CLI and other operations stay on it", async () => {
    // given
    const paths = layout()
    const replay = replayCli()
    const library = healthyLibatomic()

    // when
    const { transport, selection, client, initialStatus } = await select("napi", paths, replay, library.addon)
    const probes = replay.requests.map((request) => request.args.slice(0, 2).join(" "))
    replay.requests.length = 0
    await client.status({ cwd: paths.repository })
    await client.queryPlan({ cwd: paths.repository, plan: JSON.parse(cliCapture("query-plan-input.json")) })
    await client.vaultContext({ cwd: paths.repository })
    await client.queryEntities({ cwd: paths.repository, filePath: "src/greet.ts" })

    // then
    expect(transport.kind).toBe("napi")
    expect(selection()).toMatchObject({ requested: "napi", active: "napi" })
    expect(initialStatus).toEqual(JSON.parse(cliCapture("status-json.txt")))
    expect(probes).toEqual(["status --json", "query plan", "vault context"])
    expect(replay.requests.map((request) => request.args.slice(0, 2).join(" "))).toEqual(["query entities"])
  })

  test("#given auto is requested and libatomic passes parity #when selected #then napi activates with requested auto", async () => {
    // given
    const paths = layout()
    const replay = replayCli()
    const library = healthyLibatomic()

    // when
    const { transport, selection, initialStatus } = await select("auto", paths, replay, library.addon)

    // then
    expect(transport.kind).toBe("napi")
    expect(selection()).toMatchObject({ requested: "auto", active: "napi" })
    expect(selection().reason).toBeUndefined()
    expect(initialStatus).toEqual(JSON.parse(cliCapture("status-json.txt")))
  })

  test.each([
    ["no libatomic next to the executable", { libatomic: false }, undefined, "libatomic-runtime.json not found"],
    [
      "a libatomic for another release",
      { libatomic: { version: "0.23.0" } },
      undefined,
      "does not match atomic 0.22.1",
    ],
    [
      "a library the runtime cannot load",
      {},
      new Error("dlopen: bad image"),
      "libatomic failed to load: dlopen: bad image",
    ],
    [
      "a libatomic that answers status differently",
      {},
      healthyLibatomic({
        status: () => statusReply(cliCapture("status-json.txt").replace("lingering-forest-6f46", "other-view")),
      }).addon,
      "answered status, query plan, and vault context differently",
    ],
    [
      "a libatomic that fails status",
      {},
      healthyLibatomic({
        status: () => {
          throw new Error("Status unavailable")
        },
      }).addon,
      "did not answer status, query plan, and vault context: Status unavailable",
    ],
    [
      "a libatomic that answers the probe plan differently",
      {},
      healthyLibatomic({
        plan: () => planReply('{"nodes":[],"edges":[],"step_stats":[],"elapsed_ms":0}'),
      }).addon,
      "answered status, query plan, and vault context differently",
    ],
    [
      "a libatomic that fails the probe plan",
      {},
      healthyLibatomic({
        plan: () => {
          throw new Error("Operation is not implemented or not supported")
        },
      }).addon,
      "did not answer status, query plan, and vault context: Operation is not implemented or not supported",
    ],
    [
      "a libatomic that answers vault context differently",
      {},
      healthyLibatomic({
        vault: () => vaultContextReply('{"memories":[]}'),
      }).addon,
      "answered status, query plan, and vault context differently",
    ],
    [
      "a libatomic that fails vault context",
      {},
      healthyLibatomic({
        vault: () => {
          throw new Error("Vault service unavailable")
        },
      }).addon,
      "did not answer status, query plan, and vault context: Vault service unavailable",
    ],
  ] as const)(
    "#given napi is requested with %s #when selected #then the CLI transport stays with that reason",
    async (_name, options, addon, reason) => {
      // given
      const paths = layout(options)
      const replay = replayCli()

      // when
      const { transport, selection, client } = await select("napi", paths, replay, addon)
      const answer = await client.queryPlan({
        cwd: paths.repository,
        plan: JSON.parse(cliCapture("query-plan-input.json")),
      })

      // then
      expect(transport.kind).toBe("cli")
      expect(selection()).toMatchObject({ requested: "napi", active: "cli" })
      expect(selection().reason).toContain(reason)
      expect(answer).toEqual(JSON.parse(cliCapture("query-plan.json")))
    },
  )

  test.each([
    ["no libatomic next to the executable", { libatomic: false }, undefined],
    ["a library the runtime cannot load", {}, new Error("dlopen: bad image")],
    [
      "a libatomic that answers vault context differently",
      {},
      healthyLibatomic({ vault: () => vaultContextReply('{"memories":[]}') }).addon,
    ],
  ] as const)(
    "#given auto is requested with %s #when selected #then the CLI transport stays quietly with no reason",
    async (_name, options, addon) => {
      // given
      const paths = layout(options)
      const replay = replayCli()

      // when
      const { transport, selection } = await select("auto", paths, replay, addon)

      // then
      expect(transport.kind).toBe("cli")
      expect(selection()).toEqual({ requested: "auto", active: "cli" })
      expect(selection().reason).toBeUndefined()
    },
  )

  test("#given the CLI itself cannot answer the probe plan #when napi is selected #then the reason names the CLI and libatomic is not asked", async () => {
    // given
    const paths = layout()
    const library = healthyLibatomic()
    const replay = replayCli((request) =>
      request.args[0] === "query" ? exited("", 128, "✗ Internal error: index is not built\n") : undefined,
    )

    // when
    const { transport, selection } = await select("napi", paths, replay, library.addon)

    // then
    expect(transport.kind).toBe("cli")
    expect(selection().reason).toStartWith(
      "the CLI did not answer status, query plan, and vault context: command_failed",
    )
    expect(library.calls).toEqual([])
  })

  test.each(["napi", "auto"] as const)(
    "#given an active %s transport #when libatomic alone fails three times #then the selection reports the CLI with the failure",
    async (requested) => {
      // given
      const paths = layout()
      let healthy = true
      const library = healthyLibatomic({
        plan: () => {
          if (healthy) return planReply(cliCapture("query-plan.json"))
          throw new Error("Internal error: handler panicked")
        },
      })
      const { selection, client } = await select(requested, paths, replayCli(), library.addon)
      const plan = { cwd: paths.repository, plan: JSON.parse(cliCapture("query-plan-input.json")) }

      // when
      healthy = false
      for (const _attempt of [1, 2, 3]) await client.queryPlan(plan)

      // then
      expect(selection()).toMatchObject({ requested, active: "cli" })
      expect(selection().reason).toContain("Internal error: handler panicked")
    },
  )
})

describe("transport inspection without a broker", () => {
  const inspect = (requested: OmoAtomicBrokerTransport, paths: ReturnType<typeof layout>, replay = replayCli()) =>
    inspectAtomicTransport({
      requested,
      repository: paths.repository,
      binaryPath: paths.executable,
      environment: { PATH: paths.pathValue },
      host: HOST,
      spawn: replay.spawn,
    }).then((selection) => ({ selection, commands: replay.requests.map((request) => request.args.join(" ")) }))

  test("#given the default transport #when inspected #then Atomic is not run", async () => {
    // when
    const { selection, commands } = await inspect("cli", layout())

    // then
    expect(selection).toEqual({ requested: "cli", active: "cli" })
    expect(commands).toEqual([])
  })

  test("#given reactor is requested without atomicd #when inspected #then the reason is reported and only the version was read", async () => {
    // when
    const { selection, commands } = await inspect("reactor", layout())

    // then
    expect(selection).toMatchObject({ requested: "reactor", active: "cli" })
    expect(selection.reason).toStartWith("atomicd is not installed: ")
    expect(commands).toEqual(["--version"])
  })

  test("#given napi is requested with a matching libatomic #when inspected #then the library is reported and only the version was read", async () => {
    // given
    const paths = layout()

    // when
    const { selection, commands } = await inspect("napi", paths)

    // then
    expect(selection).toEqual({ requested: "napi", active: "napi", detail: join(paths.runtime, "libatomic.dylib") })
    expect(commands).toEqual(["--version"])
  })

  test("#given a missing executable #when inspected #then the CLI transport is reported with that reason", async () => {
    // given
    const paths = layout()

    // when
    const { selection } = await inspect("napi", { ...paths, executable: join(paths.runtime, "missing") })

    // then
    expect(selection).toEqual({ requested: "napi", active: "cli", reason: "the atomic executable was not found" })
  })

  test("#given auto is requested with or without libatomic #when inspected #then napi reports the library and fallback stays quiet", async () => {
    // given
    const present = layout()
    const absent = layout({ libatomic: false })

    // when
    const [withLib, withoutLib, missingExe] = await Promise.all([
      inspect("auto", present),
      inspect("auto", absent),
      inspect("auto", { ...present, executable: join(present.runtime, "missing") }),
    ])

    // then
    expect(withLib.selection).toEqual({
      requested: "auto",
      active: "napi",
      detail: join(present.runtime, "libatomic.dylib"),
    })
    expect(withoutLib.selection).toEqual({ requested: "auto", active: "cli" })
    expect(missingExe.selection).toEqual({ requested: "auto", active: "cli" })
  })
})
