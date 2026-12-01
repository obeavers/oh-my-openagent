import { describe, expect, test } from "bun:test"
import type { AtomicClient } from "./client"
import { workspaceCommands } from "./client-workspace"
import { AtomicError } from "./errors"
import type { AtomicWorkspaceDescriptor } from "./workspace-descriptor"
import { workspaceLeases } from "./workspace-leases"
import type { WorkspaceStore } from "./workspace-store"

const WORKSPACE_ID = "atomic-0123456789abcdef0123456789abcdef"

function makeDescriptor(overrides: Partial<AtomicWorkspaceDescriptor> = {}): AtomicWorkspaceDescriptor {
  return {
    schema_version: 1,
    workspace_id: WORKSPACE_ID,
    repository_root: "/repo",
    source_view: "dev",
    target_view: "dev",
    view: WORKSPACE_ID,
    base_state: "3NFBH64KCL4BASOFGCB5XN4PRVXJ5WWFLCB4EG6AZ7N3C7P3GZAQ",
    base_dir: "/sandboxes/ws",
    sandbox_dir: "/sandboxes/ws/tree",
    relative_cwd: ".",
    owner: { host: { pid: process.pid, hostname: "host" } },
    owner_marker_hash: "0".repeat(64),
    session_id: "sess-1",
    work_item: "item-1",
    executor: "pi",
    lifecycle_run_id: "run-1",
    lifecycle_ended: false,
    lease_seconds: 60,
    phase: "running",
    created_at: new Date().toISOString(),
    ...overrides,
  }
}

function harness(options: {
  readonly renew: (attempt: number) => Promise<unknown>
  readonly runWrapper?: (attempt: number, operation: () => Promise<void>) => Promise<void>
  readonly maxTransientRetries?: number
  readonly retryBaseMs?: number
}) {
  let current = makeDescriptor()
  let clock = 1_000_000
  let renewAttempts = 0
  let runAttempts = 0
  const saved: AtomicWorkspaceDescriptor[] = []
  const warnings: string[] = []
  const scheduled: { callback: () => void; ms: number; active: boolean }[] = []

  const receipt = {
    run_id: current.lifecycle_run_id,
    owner_agent: "omo",
    owner_session_id: current.session_id,
    executor_agent: current.executor,
    work_item_id: current.work_item,
    view: current.view,
    workdir: current.sandbox_dir,
    expires_at: 2_000_000_000,
  }

  const client = {
    [workspaceCommands]: {
      async lifecycleRenew() {
        renewAttempts += 1
        return options.renew(renewAttempts)
      },
    },
  } as unknown as AtomicClient

  const store = {
    async load() {
      return current
    },
    async save(next: AtomicWorkspaceDescriptor) {
      current = next
      saved.push(next)
      return next
    },
  } as unknown as WorkspaceStore

  const leases = workspaceLeases({
    client,
    store,
    warn: (message) => warnings.push(message),
    now: () => clock,
    maxTransientRetries: options.maxTransientRetries ?? 3,
    retryBaseMs: options.retryBaseMs ?? 100,
    run: async (operation) => {
      runAttempts += 1
      if (options.runWrapper) return options.runWrapper(runAttempts, operation)
      return operation()
    },
    setTimer: (callback, ms) => {
      const entry = { callback, ms, active: true }
      scheduled.push(entry)
      return entry
    },
    clearTimer: (handle) => {
      const entry = handle as { active: boolean }
      entry.active = false
    },
  })

  async function fireNext(advanceClock = true) {
    const entry = scheduled.find((item) => item.active)
    if (!entry) throw new Error("No active scheduled timer")
    entry.active = false
    if (advanceClock) clock += entry.ms
    entry.callback()
    await Bun.sleep(5)
  }

  return {
    leases,
    receipt,
    scheduled,
    warnings,
    saved,
    current: () => current,
    advance: (ms: number) => {
      clock += ms
    },
    fireNext,
    activeTimers: () => scheduled.filter((item) => item.active),
  }
}

describe("workspaceLeases", () => {
  test("#given transient lifecycleRenew errors #when renewing within TTL #then it retries with backoff and keeps phase running on recovery", async () => {
    // given
    let receiptRef: unknown
    const h = harness({
      async renew(attempt) {
        if (attempt === 1) throw new AtomicError("lock_timeout", { operation: "renew", sideEffectsPossible: false })
        if (attempt === 2)
          throw new AtomicError("operation_indeterminate", { operation: "renew", sideEffectsPossible: true })
        return receiptRef
      },
    })
    receiptRef = h.receipt
    h.leases.schedule(WORKSPACE_ID, 60)

    // when: first two renewals fail transiently, third succeeds
    await h.fireNext()
    expect(h.current().phase).toBe("running")
    expect(h.activeTimers()[0]?.ms).toBe(100)

    await h.fireNext()
    expect(h.current().phase).toBe("running")
    expect(h.activeTimers()[0]?.ms).toBe(200)

    await h.fireNext()

    // then: recovered to running with normal renewal interval and zero retained saves
    expect(h.current().phase).toBe("running")
    expect(h.saved).toEqual([])
    expect(h.activeTimers()[0]?.ms).toBe(20_000)
    h.leases.close()
  })

  test("#given run() lock acquisition fails transiently with lock_timeout #when retrying within TTL #then it recovers without retaining", async () => {
    // given
    let receiptRef: unknown
    const h = harness({
      async renew() {
        return receiptRef
      },
      async runWrapper(attempt, operation) {
        if (attempt === 1) throw new AtomicError("lock_timeout", { operation: "lock", sideEffectsPossible: false })
        return operation()
      },
    })
    receiptRef = h.receipt
    h.leases.schedule(WORKSPACE_ID, 60)

    // when
    await h.fireNext()
    expect(h.current().phase).toBe("running")
    expect(h.activeTimers()).toHaveLength(1)
    await h.fireNext()

    // then
    expect(h.current().phase).toBe("running")
    expect(h.saved).toEqual([])
    h.leases.close()
  })

  test("#given non-transient ownership_mismatch #when renewing #then it immediately transitions to retained", async () => {
    // given
    const h = harness({
      async renew() {
        return { run_id: "foreign-run", view: "other" }
      },
    })
    h.leases.schedule(WORKSPACE_ID, 60)

    // when
    await h.fireNext()

    // then
    expect(h.current().phase).toBe("retained")
    expect(h.current().retained_reason).toBe("lease_renewal_lost")
    expect(h.activeTimers()).toHaveLength(0)
  })

  test("#given transient renew errors exceeding maxTransientRetries #when retries are exhausted #then it transitions to retained", async () => {
    // given
    const h = harness({
      maxTransientRetries: 2,
      async renew() {
        throw new AtomicError("timeout", { operation: "renew", sideEffectsPossible: false })
      },
    })
    h.leases.schedule(WORKSPACE_ID, 60)

    // when: attempts 1 and 2 retry, attempt 3 exhausts budget
    await h.fireNext()
    expect(h.current().phase).toBe("running")
    await h.fireNext()
    expect(h.current().phase).toBe("running")
    await h.fireNext()

    // then
    expect(h.current().phase).toBe("retained")
    expect(h.current().retained_reason).toBe("lease_renewal_lost")
    expect(h.activeTimers()).toHaveLength(0)
  })

  test("#given transient renew error after TTL expires #when remaining window is zero #then it transitions to retained", async () => {
    // given
    const h = harness({
      maxTransientRetries: 5,
      async renew() {
        throw new AtomicError("lock_timeout", { operation: "renew", sideEffectsPossible: false })
      },
    })
    h.leases.schedule(WORKSPACE_ID, 60)

    // when: clock advances past the 60s lease TTL before renewal fires
    h.advance(61_000)
    await h.fireNext(false)

    // then
    expect(h.current().phase).toBe("retained")
    expect(h.current().retained_reason).toBe("lease_renewal_lost")
    expect(h.activeTimers()).toHaveLength(0)
  })

  test("#given run() lock acquisition fails with lock_timeout past maxTransientRetries #when retries are exhausted #then store.save is never called outside the lock", async () => {
    // given
    const h = harness({
      maxTransientRetries: 2,
      async renew() {
        throw new Error("renew should not run when lock acquisition fails")
      },
      async runWrapper() {
        throw new AtomicError("lock_timeout", { operation: "lock", sideEffectsPossible: false })
      },
    })
    h.leases.schedule(WORKSPACE_ID, 60)

    // when: attempts 1 and 2 retry, attempt 3 exhausts budget
    await h.fireNext()
    await h.fireNext()
    await h.fireNext()

    // then: never writes to store without the lock, cancels timer, emits warning
    expect(h.saved).toEqual([])
    expect(h.current().phase).toBe("running")
    expect(h.activeTimers()).toHaveLength(0)
    expect(h.warnings.some((message) => message.includes("lease renewal failed"))).toBe(true)
  })

  test("#given an active lease timer #when dispose is called #then timers are cleared and further schedules or renewals are prevented", async () => {
    // given
    let renewCalls = 0
    const h = harness({
      async renew() {
        renewCalls += 1
        return h.receipt
      },
    })
    h.leases.schedule(WORKSPACE_ID, 60)
    const firstTimer = h.scheduled[0]
    expect(h.activeTimers()).toHaveLength(1)

    // when
    h.leases.dispose()
    h.leases.schedule("atomic-fedcba9876543210fedcba9876543210", 60)
    firstTimer?.callback()
    await Promise.resolve()

    // then
    expect(h.activeTimers()).toHaveLength(0)
    expect(h.scheduled).toHaveLength(1)
    expect(renewCalls).toBe(0)
  })
})
