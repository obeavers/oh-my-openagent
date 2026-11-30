import { expect, test } from "bun:test"
import {
  AtomicError,
  type AtomicContextDiagnostic,
  type AtomicContextReference,
  type AtomicContextRequest,
  type AtomicContextService,
} from "@oh-my-opencode/atomic-core"
import { OmoAtomicSettingsSchema } from "@oh-my-opencode/omo-config-core"
import { ConnectionLost, type BrokerConnection } from "./broker-connection"
import { brokerContext } from "./broker-context"

const baseRequest: AtomicContextRequest = {
  sessionId: "sess-1",
  scope: {
    cwd: "/repo",
    repository: "/repo",
    view: "dev",
    needsReindex: false,
  },
  query: "auth flow",
}

const fallbackReference: AtomicContextReference = {
  reference: "local fallback reference",
  stale: false,
  cacheKey: "local-key",
  selectedMemoryIds: ["mem-1"],
}

function makeLocal(overrides?: Partial<AtomicContextService>): AtomicContextService {
  return {
    prepare: async () => undefined as never,
    search: async () => ({ candidates: [], selectedMemoryIds: [], stale: false }),
    retrieve: async () => fallbackReference,
    inject: async () => fallbackReference,
    invalidate: () => {},
    forgetSession: () => {},
    ...overrides,
  }
}

test("given a disconnected broker when inject is called then it warns once per session and falls back to local inject", async () => {
  // given
  const warnings: Array<{ sessionId: string; code: AtomicContextDiagnostic }> = []
  let localCalls = 0
  const connection: BrokerConnection = {
    async request() {
      throw new ConnectionLost("atomic/context", false, false)
    },
    close() {},
  }
  const local = makeLocal({
    async inject() {
      localCalls += 1
      return fallbackReference
    },
  })
  const policy = OmoAtomicSettingsSchema.parse({ context: { enabled: true } }).context
  const service = brokerContext(connection, local, policy, (d) => warnings.push(d))
  // when
  const first = await service.inject(baseRequest)
  const second = await service.inject(baseRequest)
  // then
  expect(first).toEqual(fallbackReference)
  expect(second).toEqual(fallbackReference)
  expect(localCalls).toBe(2)
  expect(warnings).toEqual([{ sessionId: "sess-1", code: "broker_unavailable" }])
})

test("given an AtomicError from the broker when inject is called then it warns with that error code and falls back to local inject", async () => {
  // given
  const warnings: Array<{ sessionId: string; code: AtomicContextDiagnostic }> = []
  const connection: BrokerConnection = {
    async request() {
      throw new AtomicError("timeout", { operation: "atomic/context", sideEffectsPossible: false })
    },
    close() {},
  }
  const policy = OmoAtomicSettingsSchema.parse({ context: { enabled: true } }).context
  const service = brokerContext(connection, makeLocal(), policy, (d) => warnings.push(d))
  // when
  const result = await service.inject(baseRequest)
  // then
  expect(result).toEqual(fallbackReference)
  expect(warnings).toEqual([{ sessionId: "sess-1", code: "timeout" }])
})

test("given a cancelled request when inject fails then it returns undefined without warning or local fallback", async () => {
  // given
  const warnings: Array<{ sessionId: string; code: AtomicContextDiagnostic }> = []
  let localCalls = 0
  const controller = new AbortController()
  const connection: BrokerConnection = {
    async request() {
      controller.abort()
      throw new AtomicError("cancelled", { operation: "atomic/context", sideEffectsPossible: false })
    },
    close() {},
  }
  const local = makeLocal({
    async inject() {
      localCalls += 1
      return fallbackReference
    },
  })
  const policy = OmoAtomicSettingsSchema.parse({ context: { enabled: true } }).context
  const service = brokerContext(connection, local, policy, (d) => warnings.push(d))
  // when
  const result = await service.inject({ ...baseRequest, signal: controller.signal })
  // then
  expect(result).toBeUndefined()
  expect(localCalls).toBe(0)
  expect(warnings).toEqual([])
})

test("given a non-AtomicError from the broker when inject is called then it warns with broker_unavailable and falls back cleanly", async () => {
  // given
  const warnings: Array<{ sessionId: string; code: AtomicContextDiagnostic }> = []
  const connection: BrokerConnection = {
    async request() {
      throw new Error("socket hang up")
    },
    close() {},
  }
  const policy = OmoAtomicSettingsSchema.parse({ context: { enabled: true } }).context
  const service = brokerContext(connection, makeLocal(), policy, (d) => warnings.push(d))
  // when
  const result = await service.inject(baseRequest)
  // then
  expect(result).toEqual(fallbackReference)
  expect(warnings).toEqual([{ sessionId: "sess-1", code: "broker_unavailable" }])
})
