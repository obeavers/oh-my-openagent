import { describe, expect, test } from "bun:test"
import { createReplaySpawn, exited, readFixture } from "./__fixtures__/replay-spawn"
import { AtomicError, createAtomicClient, forkAtomicChildSession, parseAtomicSessionFork } from "./index"

const SUPPORTED = { major: 0, minor: 22, patch: 1, text: "0.22.1" }
const FUTURE = { major: 0, minor: 24, patch: 0, text: "0.24.0" }
const call = { cwd: "/tmp/atomic-fixture/repo" }

const SESSION_FORK_HELP = [
  "Fork a session at a turn boundary into a new child session",
  "",
  "usage: atomic session fork [OPTIONS] --at-turn <AT_TURN> --child <CHILD> <PARENT_SESSION_ID>",
  "",
  "Options:",
  "      --at-turn <AT_TURN>  Turn number to fork at (inherits turns 0..=N)",
  "      --child <CHILD>      External session ID for the new child session",
  "      --no-color           Disable ANSI color in output",
].join("\n")

async function rejection(promise: Promise<unknown>): Promise<AtomicError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  if (!(error instanceof AtomicError)) throw new Error(`expected an AtomicError, got ${String(error)}`)
  return error
}

describe("parseAtomicSessionFork", () => {
  test("#given 0.22.1 session fork fixture #when parsed #then all lineage fields are returned", () => {
    // given
    const stdout = readFixture("session-fork.txt")

    // when
    const parsed = parseAtomicSessionFork(stdout)

    // then
    expect(parsed).toEqual({
      parent_session_id: "ses_parent_fixture",
      parent_manifest: "5475HY42CZS76EN5WD536TYLAMC7BC342DSFMTVO4HSQHLLLDLMA",
      child_session_id: "ses_child_fixture",
      child_manifest: "B7FBBUDFL624GW2J7IZA6FBBCFB3LWRCAPQM5YK56W2RBBOHAY7A",
      fork_turn: 0,
    })
  })

  test.each([
    { name: "empty stdout", stdout: "" },
    {
      name: "missing fork turn",
      stdout: "Forked session p\n  Parent manifest: A\n  Child session: c\n  Child manifest: B\n",
    },
    {
      name: "negative fork turn",
      stdout: "Forked session p\n  Parent manifest: A\n  Child session: c\n  Child manifest: B\n  Fork turn: -1\n",
    },
    {
      name: "blank parent id",
      stdout: "Forked session    \n  Parent manifest: A\n  Child session: c\n  Child manifest: B\n  Fork turn: 0\n",
    },
  ])(
    "#given malformed output ($name) #when parsed #then throws invalid_response with sideEffectsPossible",
    ({ stdout }) => {
      // when
      let caught: unknown
      try {
        parseAtomicSessionFork(stdout)
      } catch (error) {
        caught = error
      }

      // then
      expect(caught).toBeInstanceOf(AtomicError)
      const error = caught as AtomicError
      expect([error.code, error.operation, error.sideEffectsPossible]).toEqual([
        "invalid_response",
        "session fork",
        true,
      ])
    },
  )
})

describe("client.sessionFork", () => {
  test("#given valid arguments #when sessionFork runs #then argv passes flags and double-dash before parent id", async () => {
    // given
    const replay = createReplaySpawn(() => exited(readFixture("session-fork.txt")))
    const client = createAtomicClient({
      executable: "/opt/atomic/bin/atomic",
      spawn: replay.spawn,
      environment: {},
      version: SUPPORTED,
    })

    // when
    const result = await client.sessionFork({
      ...call,
      parentSessionId: "-parent-with-dash",
      childSessionId: "ses_child_fixture",
      atTurn: 0,
    })

    // then
    expect(result.fork_turn).toBe(0)
    expect(replay.requests.map((request) => request.args)).toEqual([
      ["session", "fork", "--no-color", "--at-turn=0", "--child=ses_child_fixture", "--", "-parent-with-dash"],
    ])
  })

  test.each([
    { name: "empty parent", parentSessionId: "", childSessionId: "c", atTurn: 0 },
    { name: "whitespace child", parentSessionId: "p", childSessionId: "   ", atTurn: 0 },
    { name: "negative turn", parentSessionId: "p", childSessionId: "c", atTurn: -1 },
    { name: "fractional turn", parentSessionId: "p", childSessionId: "c", atTurn: 1.5 },
  ])(
    "#given invalid input ($name) #when sessionFork runs #then rejects with invalid_input without spawning",
    async (input) => {
      // given
      const replay = createReplaySpawn(() => exited(readFixture("session-fork.txt")))
      const client = createAtomicClient({
        executable: "/opt/atomic/bin/atomic",
        spawn: replay.spawn,
        environment: {},
        version: SUPPORTED,
      })

      // when
      const error = await rejection(client.sessionFork({ ...call, ...input }))

      // then
      expect([error.code, error.operation, error.sideEffectsPossible]).toEqual(["invalid_input", "session fork", false])
      expect(replay.requests).toHaveLength(0)
    },
  )

  test("#given a degraded release #when session_fork capability probe passes or fails #then sessionFork is gated accordingly", async () => {
    // given
    const supportedReplay = createReplaySpawn((request) =>
      request.args.includes("--help") ? exited(SESSION_FORK_HELP) : exited(readFixture("session-fork.txt")),
    )
    const unsupportedReplay = createReplaySpawn(() => exited("usage: atomic session\n"))
    const supportedClient = createAtomicClient({
      executable: "/opt/atomic/bin/atomic-supported",
      spawn: supportedReplay.spawn,
      environment: {},
      version: FUTURE,
    })
    const unsupportedClient = createAtomicClient({
      executable: "/opt/atomic/bin/atomic-unsupported",
      spawn: unsupportedReplay.spawn,
      environment: {},
      version: FUTURE,
    })

    // when
    const result = await supportedClient.sessionFork({
      ...call,
      parentSessionId: "ses_parent_fixture",
      childSessionId: "ses_child_fixture",
      atTurn: 0,
    })
    const error = await rejection(
      unsupportedClient.sessionFork({
        ...call,
        parentSessionId: "ses_parent_fixture",
        childSessionId: "ses_child_fixture",
        atTurn: 0,
      }),
    )

    // then
    expect(result.child_session_id).toBe("ses_child_fixture")
    expect(supportedReplay.requests[0]?.args).toEqual(["session", "fork", "--help"])
    expect(error.code).toBe("version_unsupported")
  })
})

describe("forkAtomicChildSession", () => {
  test("#given empty or matching session IDs #when forking #then returns undefined without calling client", async () => {
    // given
    let calls = 0
    const client = {
      sessionFork: async () => {
        calls += 1
        return parseAtomicSessionFork(readFixture("session-fork.txt"))
      },
      sessionShow: async () => {
        calls += 1
        return JSON.parse(readFixture("session-show-ledger.json"))
      },
    }

    // when
    const results = await Promise.all([
      forkAtomicChildSession({ client, ...call, parentSessionId: "", childSessionId: "child" }),
      forkAtomicChildSession({ client, ...call, parentSessionId: "parent", childSessionId: "" }),
      forkAtomicChildSession({ client, ...call, parentSessionId: "same", childSessionId: "same" }),
    ])

    // then
    expect(results).toEqual([undefined, undefined, undefined])
    expect(calls).toBe(0)
  })

  test("#given explicit atTurn within committed turns #when forking #then queries sessionShow and preserves atTurn", async () => {
    // given
    const seen: string[] = []
    const expected = parseAtomicSessionFork(readFixture("session-fork.txt"))
    const client = {
      sessionFork: async (opts: { atTurn: number }) => {
        seen.push(`fork:${opts.atTurn}`)
        return expected
      },
      sessionShow: async () => {
        seen.push("show")
        return [{ session_id: "ses_parent_fixture", turn_count: 3 }, []] as const
      },
    }

    // when
    const result = await forkAtomicChildSession({
      client,
      ...call,
      parentSessionId: "ses_parent_fixture",
      childSessionId: "ses_child_fixture",
      atTurn: 1,
    })

    // then
    expect(result).toEqual(expected)
    expect(seen).toEqual(["show", "fork:1"])
  })

  test("#given explicit atTurn at or past parent turn_count #when forking #then clamps atTurn to maxCommitted", async () => {
    // given
    const seen: string[] = []
    const expected = parseAtomicSessionFork(readFixture("session-fork.txt"))
    const client = {
      sessionFork: async (opts: { atTurn: number }) => {
        seen.push(`fork:${opts.atTurn}`)
        return expected
      },
      sessionShow: async () => {
        seen.push("show")
        return [{ session_id: "ses_parent_fixture", turn_count: 1 }, []] as const
      },
    }

    // when
    const result = await forkAtomicChildSession({
      client,
      ...call,
      parentSessionId: "ses_parent_fixture",
      childSessionId: "ses_child_fixture",
      atTurn: 1,
    })

    // then
    expect(result).toEqual(expected)
    expect(seen).toEqual(["show", "fork:0"])
  })

  test("#given omitted atTurn #when parent has turns #then resolves turn_count - 1 via sessionShow", async () => {
    // given
    const seen: string[] = []
    const expected = parseAtomicSessionFork(readFixture("session-fork.txt"))
    const client = {
      sessionFork: async (opts: { atTurn: number }) => {
        seen.push(`fork:${opts.atTurn}`)
        return expected
      },
      sessionShow: async () => {
        seen.push("show")
        return [{ session_id: "ses_parent_fixture", turn_count: 3 }, []] as const
      },
    }

    // when
    const result = await forkAtomicChildSession({
      client,
      ...call,
      parentSessionId: "ses_parent_fixture",
      childSessionId: "ses_child_fixture",
    })

    // then
    expect(result).toEqual(expected)
    expect(seen).toEqual(["show", "fork:2"])
  })

  test("#given omitted atTurn #when parent has zero recorded turns #then forks at turn 0", async () => {
    // given
    const seen: string[] = []
    const expected = parseAtomicSessionFork(readFixture("session-fork.txt"))
    const client = {
      sessionFork: async (opts: { atTurn: number }) => {
        seen.push(`fork:${opts.atTurn}`)
        return expected
      },
      sessionShow: async () => {
        seen.push("show")
        return [{ session_id: "ses_parent_fixture", turn_count: 0 }, []] as const
      },
    }

    // when
    const result = await forkAtomicChildSession({
      client,
      ...call,
      parentSessionId: "ses_parent_fixture",
      childSessionId: "ses_child_fixture",
    })

    // then
    expect(result).toEqual(expected)
    expect(seen).toEqual(["show", "fork:0"])
  })

  test("#given sessionShow throws because parent has not started #when forking #then warns and returns undefined", async () => {
    // given
    let forked = false
    const warnings: Array<{ reason: string; error: unknown }> = []
    const client = {
      sessionFork: async () => {
        forked = true
        return parseAtomicSessionFork(readFixture("session-fork.txt"))
      },
      sessionShow: async () => {
        throw new AtomicError("command_failed", { operation: "session show", sideEffectsPossible: false })
      },
    }

    // when
    const result = await forkAtomicChildSession({
      client,
      ...call,
      parentSessionId: "ses_parent_fixture",
      childSessionId: "ses_child_fixture",
      warn: (reason, error) => warnings.push({ reason, error }),
    })

    // then
    expect(result).toBeUndefined()
    expect(forked).toBe(false)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.reason).toBe("session_fork_failed")
    expect(warnings[0]?.error).toBeInstanceOf(AtomicError)
  })

  test("#given sessionFork fails with version_unsupported #when forking #then warns and returns undefined", async () => {
    // given
    const warnings: Array<{ reason: string; error: unknown }> = []
    const client = {
      sessionFork: async () => {
        throw new AtomicError("version_unsupported", { operation: "session fork", sideEffectsPossible: false })
      },
      sessionShow: async () => [{ session_id: "ses_parent_fixture", turn_count: 1 }, []] as const,
    }

    // when
    const result = await forkAtomicChildSession({
      client,
      ...call,
      parentSessionId: "ses_parent_fixture",
      childSessionId: "ses_child_fixture",
      atTurn: 0,
      warn: (reason, error) => warnings.push({ reason, error }),
    })

    // then
    expect(result).toBeUndefined()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.reason).toBe("session_fork_failed")
    expect(warnings[0]?.error).toBeInstanceOf(AtomicError)
  })
})
