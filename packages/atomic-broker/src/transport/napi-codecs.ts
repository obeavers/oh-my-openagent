import type { LibatomicAddon } from "./libatomic-loader"
import type { NapiOperation } from "./napi-parsers"
import {
  decodeCallersResponse,
  decodeContentResult,
  decodeNeighborsResponse,
  decodeQuerySearchResponse,
} from "./napi-query-codec"
import {
  decodeIntentListPage,
  decodeMemoryListPage,
  decodeVaultContextResponse,
  encodeVaultContextRequest,
  encodeVaultListRequest,
} from "./napi-vault-codec"
import {
  decodeListViewsResponse,
  decodeLogPage,
  decodeReviewResponse,
  encodeLogRequest,
  encodeReviewRequest,
} from "./napi-vcs-codec"
import {
  boolField,
  encodeBase32,
  expectBool,
  expectBytes,
  expectString,
  expectUint,
  lengthDelimitedField,
  readFields,
  readLengthDelimitedField,
  stringField,
  varintField,
} from "./protobuf-wire"

const RESOLVE_REPOSITORY = "/atomic.DaemonService/ResolveRepository"
const REPOSITORY_STATUS = "/atomic.RepositoryQueryService/Status"
const REPOSITORY_LOG = "/atomic.RepositoryQueryService/Log"
const LIST_VIEWS = "/atomic.ViewService/ListViews"
const GENERATE_REVIEW = "/atomic.ReviewService/GenerateReview"
const QUERY_GRAPH = "/atomic.KnowledgeService/QueryGraph"
const GET_VAULT_CONTEXT = "/atomic.VaultService/GetVaultContext"
const LIST_VAULT_ENTRIES = "/atomic.VaultService/ListVaultEntries"
const MAX_PAGINATED_CALLS = 100

const STATUS_ENUM: Readonly<Record<number, { readonly status: string; readonly code: string }>> = {
  1: { status: "modified", code: "M" },
  2: { status: "deleted", code: "D" },
  3: { status: "untracked", code: "?" },
  4: { status: "added", code: "A" },
  5: { status: "conflicted", code: "U" },
  6: { status: "pending_untrack", code: "R" },
}

async function resolveRepository(
  addon: LibatomicAddon,
  cwd: string,
): Promise<{ repository: Buffer; rootPath?: string }> {
  const reply = await addon.call(RESOLVE_REPOSITORY, stringField(1, cwd))
  let repository: Buffer | undefined
  let rootPath: string | undefined
  for (const entry of readFields(reply)) {
    if (entry.field === 1) repository = expectBytes(entry)
    else if (entry.field === 3) {
      const rootBytes = readLengthDelimitedField(expectBytes(entry), 2)
      if (rootBytes !== undefined) rootPath = rootBytes.toString("utf8")
    }
  }
  if (repository === undefined) throw new Error("libatomic resolved no repository reference")
  return { repository, rootPath }
}

function decodeStatusResponse(reply: Uint8Array, repositoryRoot: string): string {
  let view: string | undefined
  let state: string | undefined
  let staleIndexCount = 0
  let needsReindex = false
  const entries: { path: string; status: string; code: string; details: string | null }[] = []

  for (const entry of readFields(reply)) {
    if (entry.field === 1) {
      view = expectString(entry)
    } else if (entry.field === 2) {
      const hashBytes = readLengthDelimitedField(expectBytes(entry), 1)
      if (hashBytes !== undefined) state = encodeBase32(hashBytes)
    } else if (entry.field === 3) {
      let path = ""
      let statusCode: number | undefined
      let details: string | null = null
      for (const field of readFields(expectBytes(entry))) {
        if (field.field === 1) path = expectString(field)
        else if (field.field === 2) statusCode = expectUint(field)
        else if (field.field === 6) {
          const text = expectString(field)
          details = text.length > 0 ? text : null
        }
      }
      const mapped = statusCode === undefined ? undefined : STATUS_ENUM[statusCode]
      if (mapped === undefined) throw new Error(`unknown libatomic file status enum ${String(statusCode)}`)
      entries.push({ path, status: mapped.status, code: mapped.code, details })
    } else if (entry.field === 9) {
      staleIndexCount = expectUint(entry)
    } else if (entry.field === 11) {
      needsReindex = expectBool(entry)
    }
  }

  if (view === undefined || view.length === 0) throw new Error("libatomic status returned no view")
  if (state === undefined || state.length === 0) throw new Error("libatomic status returned no view merkle")
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return JSON.stringify({
    schema_version: 1,
    repository_root: repositoryRoot,
    view,
    state,
    clean: entries.length === 0,
    needs_reindex: needsReindex,
    stale_index_count: staleIndexCount,
    entries,
  })
}

async function collectPages<T>(
  fetchPage: (
    remainingLimit: number | undefined,
    cursor: Buffer | undefined,
  ) => Promise<{
    readonly entries: readonly T[]
    readonly nextCursor?: Buffer
  }>,
  limit?: number,
): Promise<T[]> {
  const all: T[] = []
  let cursor: Buffer | undefined
  for (let page = 0; page < MAX_PAGINATED_CALLS; page += 1) {
    const remaining = limit === undefined ? undefined : limit - all.length
    if (remaining !== undefined && remaining <= 0) return all
    const result = await fetchPage(remaining, cursor)
    all.push(...result.entries)
    if (limit !== undefined && all.length >= limit) return all.slice(0, limit)
    if (result.nextCursor === undefined) return all
    cursor = result.nextCursor
  }
  throw new Error("libatomic paginated response exceeded page bound")
}

/** Executes one verified CLI-parity operation against libatomic and emits the CLI JSON stdout string. */
export async function executeNapiOperation(addon: LibatomicAddon, cwd: string, op: NapiOperation): Promise<string> {
  const { repository, rootPath } = await resolveRepository(addon, cwd)
  switch (op.kind) {
    case "status": {
      if (rootPath === undefined || rootPath.length === 0) {
        throw new Error("libatomic resolved no workspace root path")
      }
      const options = Buffer.concat([boolField(1, true), boolField(3, true)])
      const reply = await addon.call(
        REPOSITORY_STATUS,
        Buffer.concat([lengthDelimitedField(1, repository), lengthDelimitedField(3, options)]),
      )
      return decodeStatusResponse(reply, rootPath)
    }
    case "view_list": {
      if (rootPath === undefined || rootPath.length === 0) {
        throw new Error("libatomic resolved no workspace root path")
      }
      const reply = await addon.call(
        LIST_VIEWS,
        Buffer.concat([lengthDelimitedField(1, repository), boolField(2, true)]),
      )
      return decodeListViewsResponse(reply, rootPath)
    }
    case "review":
      return decodeReviewResponse(await addon.call(GENERATE_REVIEW, encodeReviewRequest(repository, op)))
    case "log": {
      const entries = await collectPages(
        async (remaining, cursor) =>
          decodeLogPage(await addon.call(REPOSITORY_LOG, encodeLogRequest(repository, op, remaining, cursor))),
        op.limit,
      )
      return JSON.stringify(entries)
    }
    case "intent_list": {
      const entries = await collectPages(async (remaining, cursor) =>
        decodeIntentListPage(
          await addon.call(LIST_VAULT_ENTRIES, encodeVaultListRequest(repository, 1, remaining, cursor)),
        ),
      )
      return JSON.stringify(entries)
    }
    case "memory_list": {
      const entries = await collectPages(
        async (remaining, cursor) =>
          decodeMemoryListPage(
            await addon.call(LIST_VAULT_ENTRIES, encodeVaultListRequest(repository, 2, remaining, cursor)),
          ),
        op.limit,
      )
      return JSON.stringify(entries)
    }
    case "query_plan": {
      const reply = await addon.call(
        QUERY_GRAPH,
        Buffer.concat([lengthDelimitedField(1, repository), lengthDelimitedField(9, stringField(1, op.plan))]),
      )
      const result = readLengthDelimitedField(reply, 5)
      if (result === undefined) throw new Error("libatomic returned no plan result")
      return result.toString("utf8")
    }
    case "query_search": {
      const parts: Buffer[] = [lengthDelimitedField(1, repository)]
      if (op.limit !== undefined) parts.push(varintField(2, op.limit))
      parts.push(lengthDelimitedField(4, stringField(1, op.query)))
      return decodeQuerySearchResponse(await addon.call(QUERY_GRAPH, Buffer.concat(parts)))
    }
    case "query_code": {
      const searchParts: Buffer[] = [stringField(1, op.pattern)]
      if (op.pathFilter !== undefined) searchParts.push(stringField(3, op.pathFilter))
      if (op.fileType !== undefined) searchParts.push(stringField(4, op.fileType))
      if (op.caseInsensitive) searchParts.push(boolField(6, true))
      if (op.maxResults !== undefined) searchParts.push(varintField(7, op.maxResults))
      const reply = await addon.call(
        QUERY_GRAPH,
        Buffer.concat([lengthDelimitedField(1, repository), lengthDelimitedField(3, Buffer.concat(searchParts))]),
      )
      return decodeContentResult(reply)
    }
    case "query_callers": {
      const reply = await addon.call(
        QUERY_GRAPH,
        Buffer.concat([lengthDelimitedField(1, repository), lengthDelimitedField(7, stringField(1, op.symbol))]),
      )
      return decodeCallersResponse(reply)
    }
    case "query_neighbors": {
      const neighborParts: Buffer[] = [stringField(1, op.nodeId)]
      if (op.depth !== undefined) neighborParts.push(varintField(3, op.depth))
      const reply = await addon.call(
        QUERY_GRAPH,
        Buffer.concat([lengthDelimitedField(1, repository), lengthDelimitedField(6, Buffer.concat(neighborParts))]),
      )
      return decodeNeighborsResponse(reply)
    }
    case "vault_context":
      return decodeVaultContextResponse(
        await addon.call(GET_VAULT_CONTEXT, encodeVaultContextRequest(repository, op)),
        op,
      )
  }
}
