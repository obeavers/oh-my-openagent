import { isDeepStrictEqual } from "node:util"
import {
  createAtomicClient,
  createCliTransport,
  type AtomicClient,
  type AtomicTransport,
} from "@oh-my-opencode/atomic-core"
import type { AtomicTransportSelection } from "../protocol/wire-schema"
import { loadLibatomic, type LibatomicDlopen } from "./libatomic-loader"
import { createLibatomicTransport, createNapiTransport } from "./napi-transport"
import { createReactorCircuitBreaker, createReactorTransport } from "./reactor-transport"
import {
  boundedText,
  describeFailure,
  findTransportPrerequisite,
  type AtomicTransportRequest,
} from "./transport-prerequisite"

const PROBE_PLAN: Parameters<AtomicClient["queryPlan"]>[0]["plan"] = {
  schema_version: 1,
  steps: [{ type: "kg_search", query: "omo transport probe", limit: 1, bind: "probe" }],
}

function withoutTimings(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutTimings)
  if (typeof value !== "object" || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "elapsed_ms")
      .map(([key, entry]) => [key, withoutTimings(entry)]),
  )
}

/** Runs one read through the CLI and through the candidate; returns why the candidate cannot be used, if so. */
async function mismatch<T>(probe: {
  readonly subject: string
  readonly operation: string
  readonly cli: AtomicClient
  readonly candidate: AtomicClient
  readonly read: (client: AtomicClient) => Promise<T>
  readonly facts: (answer: T) => unknown
}): Promise<string | undefined> {
  let expected: T
  try {
    expected = await probe.read(probe.cli)
  } catch (error) {
    return `the CLI did not answer ${probe.operation}: ${describeFailure(error)}`
  }
  let actual: T
  try {
    actual = await probe.read(probe.candidate)
  } catch (error) {
    return `${probe.subject} did not answer ${probe.operation}: ${describeFailure(error)}`
  }
  return isDeepStrictEqual(probe.facts(expected), probe.facts(actual))
    ? undefined
    : `${probe.subject} answered ${probe.operation} differently from the CLI`
}

/**
 * Chooses the broker's transport. A requested transport is used only after it answered a read on this
 * repository exactly as the CLI transport did; every other outcome keeps the CLI transport with the reason.
 */
export async function selectAtomicTransport(
  request: AtomicTransportRequest & { readonly dlopen?: LibatomicDlopen },
): Promise<{ readonly transport: AtomicTransport; readonly selection: () => AtomicTransportSelection }> {
  const cli = createCliTransport(request.binding)
  const found = await findTransportPrerequisite(request)
  const call = { cwd: request.repository }
  const clientOf = (transport: AtomicTransport) =>
    createAtomicClient({ ...request.binding, version: request.version, transport })
  const fallback = (reason: string) => {
    const selection = { requested: found.requested, active: "cli" as const, reason: boundedText(reason) }
    return { transport: cli, selection: () => selection }
  }

  if (found.requested === "cli") return { transport: cli, selection: () => ({ requested: "cli", active: "cli" }) }

  if (found.requested === "reactor") {
    if (found.service.kind === "unavailable") return fallback(found.service.reason)
    const { environment } = found.service
    const transport = createReactorTransport(request.binding, environment)
    // Hooks record through the service's provenance area, where every routed hook failed in gate G2, so the
    // service must answer a provenance read as well as a repository read before any hook is routed to it.
    const reason = await mismatch({
      subject: "the Atomic service",
      operation: "status and the provenance summary",
      cli: clientOf(cli),
      candidate: clientOf(transport),
      read: async (client) => {
        const status = await client.status(call)
        return { status, provenance: await client.attestSummary({ ...call, view: status.view }) }
      },
      facts: ({ status, provenance }) => [status.repository_root, status.view, status.state, provenance],
    })
    if (reason !== undefined) return fallback(reason)
    const detail = boundedText(found.service.detail)
    const guarded = createReactorCircuitBreaker({ reactor: transport, cli })
    return {
      transport: guarded.transport,
      selection: () => {
        const demotion = guarded.demotion()
        return demotion === undefined
          ? { requested: "reactor" as const, active: "reactor" as const, detail, environment }
          : { requested: "reactor" as const, active: "cli" as const, reason: boundedText(demotion) }
      },
    }
  }

  if (found.library.kind === "unavailable") return fallback(found.library.reason)
  const loaded = loadLibatomic(found.library, request.dlopen)
  if (loaded.kind === "unavailable") return fallback(loaded.reason)
  const reason = await mismatch({
    subject: "libatomic",
    operation: "status and query plan",
    cli: clientOf(cli),
    candidate: clientOf(createLibatomicTransport(loaded.addon)),
    read: async (client) => ({
      status: await client.status(call),
      plan: await client.queryPlan({ ...call, plan: PROBE_PLAN }),
    }),
    facts: ({ status, plan }) => ({ status, plan: withoutTimings(plan) }),
  })
  if (reason !== undefined) return fallback(reason)
  const napi = createNapiTransport({ addon: loaded.addon, cli })
  const detail = boundedText(
    `status, query (plan/search/code/callers/neighbors), and vault context in process (${loaded.library}); other operations through the CLI`,
  )
  return {
    transport: napi.transport,
    selection: () => {
      const demotion = napi.demotion()
      return demotion === undefined
        ? { requested: "napi", active: "napi", detail }
        : { requested: "napi", active: "cli", reason: boundedText(demotion) }
    },
  }
}
