import type { NapiOperation } from "./napi-parsers"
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

type ReviewOp = Extract<NapiOperation, { readonly kind: "review" }>
type LogOp = Extract<NapiOperation, { readonly kind: "log" }>

const VIEW_SCOPE_ENUM: Readonly<Record<number, string>> = {
  1: "draft",
  2: "shared",
}

type DecodedLogEntry = {
  readonly sequence: number
  readonly hash: string
  readonly state: string
  readonly message: string
  readonly authors?: readonly { readonly name: string; readonly email: string }[]
  readonly timestamp: string
  readonly is_tagged: boolean
}

function formatProtoTimestamp(payload: Uint8Array): string {
  let seconds = 0
  let nanos = 0
  for (const field of readFields(payload)) {
    if (field.field === 1) seconds = expectUint(field)
    else if (field.field === 2) nanos = expectUint(field)
  }
  if (nanos >= 1_000_000_000) throw new Error(`invalid protobuf timestamp nanos ${nanos}`)
  const iso = new Date(seconds * 1000).toISOString()
  const base = iso.slice(0, 19)
  let fraction = ""
  if (nanos !== 0) {
    if (nanos % 1_000_000 === 0) fraction = `.${String(Math.floor(nanos / 1_000_000)).padStart(3, "0")}`
    else if (nanos % 1_000 === 0) fraction = `.${String(Math.floor(nanos / 1_000)).padStart(6, "0")}`
    else fraction = `.${String(nanos).padStart(9, "0")}`
  }
  return `${base}${fraction}+00:00`
}

export function decodeListViewsResponse(reply: Uint8Array, repositoryRoot: string): string {
  let currentView: string | undefined
  const views: {
    name: string
    current: boolean
    scope: string
    parent: string | null
    change_count: number
    own_change_count: number
    inherited_change_count: number
    state: string
    set_id: null
  }[] = []

  for (const entry of readFields(reply)) {
    if (entry.field !== 1) continue
    let name = ""
    let scopeCode: number | undefined
    let parent: string | null = null
    let state: string | undefined
    let protoChangeCount = 0
    let current = false
    let ownChangeCount = 0
    let hasOwnChangeCount = false
    let inheritedChangeCount = 0
    let hasInheritedChangeCount = false

    for (const field of readFields(expectBytes(entry))) {
      if (field.field === 1) {
        name = expectString(field)
      } else if (field.field === 2) {
        scopeCode = expectUint(field)
      } else if (field.field === 3) {
        const text = expectString(field)
        parent = text.length > 0 ? text : null
      } else if (field.field === 4) {
        const hashBytes = readLengthDelimitedField(expectBytes(field), 1)
        if (hashBytes !== undefined) state = encodeBase32(hashBytes)
      } else if (field.field === 5) {
        protoChangeCount = expectUint(field)
      } else if (field.field === 6) {
        current = expectBool(field)
      } else if (field.field === 9) {
        ownChangeCount = expectUint(field)
        hasOwnChangeCount = true
      } else if (field.field === 10) {
        inheritedChangeCount = expectUint(field)
        hasInheritedChangeCount = true
      }
    }

    const scope = scopeCode === undefined ? undefined : VIEW_SCOPE_ENUM[scopeCode]
    if (name.length === 0) throw new Error("libatomic view list returned a view without a name")
    if (scope === undefined) throw new Error(`unknown libatomic view scope enum ${String(scopeCode)}`)
    if (state === undefined || state.length === 0) throw new Error(`libatomic view ${name} returned no head state`)
    const own = hasOwnChangeCount ? ownChangeCount : hasInheritedChangeCount ? 0 : protoChangeCount
    const total = own + inheritedChangeCount
    if (current) currentView = name
    views.push({
      name,
      current,
      scope,
      parent,
      change_count: total,
      own_change_count: own,
      inherited_change_count: inheritedChangeCount,
      state,
      set_id: null,
    })
  }

  if (currentView === undefined) throw new Error("libatomic view list returned no current view")
  views.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return JSON.stringify({
    schema_version: 1,
    source: "local",
    repository_root: repositoryRoot,
    remote: null,
    current_view: currentView,
    views,
  })
}

export function encodeReviewRequest(repository: Buffer, op: ReviewOp): Buffer {
  const parts: Buffer[] = [lengthDelimitedField(1, repository)]
  if (op.turn !== undefined) parts.push(stringField(2, op.turn))
  if (op.intent !== undefined) parts.push(stringField(3, op.intent))
  if (op.change !== undefined) parts.push(stringField(4, op.change))
  if (op.view !== undefined) parts.push(stringField(5, op.view))
  if (op.fromView !== undefined) parts.push(stringField(6, op.fromView))
  if (op.toView !== undefined) parts.push(stringField(7, op.toView))
  return Buffer.concat(parts)
}

export function decodeReviewResponse(reply: Uint8Array): string {
  const report = readLengthDelimitedField(reply, 1)
  if (report === undefined) throw new Error("libatomic review returned no report")
  const payload = readLengthDelimitedField(report, 2)
  if (payload === undefined || payload.length === 0) throw new Error("libatomic review returned an empty report")
  return payload.toString("utf8")
}

export function encodeLogRequest(repository: Buffer, op: LogOp, remainingLimit?: number, cursor?: Buffer): Buffer {
  const parts: Buffer[] = [lengthDelimitedField(1, repository)]
  if (op.all) parts.push(boolField(2, true))
  if (op.view !== undefined) parts.push(stringField(3, op.view))
  if (cursor !== undefined) parts.push(lengthDelimitedField(4, cursor))
  if (remainingLimit !== undefined) parts.push(lengthDelimitedField(5, varintField(1, remainingLimit)))
  if (op.path !== undefined) parts.push(stringField(6, op.path))
  if (op.tagsOnly) parts.push(boolField(7, true))
  return Buffer.concat(parts)
}

export function decodeLogPage(reply: Uint8Array): {
  readonly entries: readonly DecodedLogEntry[]
  readonly nextCursor?: Buffer
} {
  const entries: DecodedLogEntry[] = []
  let nextCursor: Buffer | undefined

  for (const entry of readFields(reply)) {
    if (entry.field === 2) {
      const bytes = expectBytes(entry)
      if (bytes.length > 0) nextCursor = bytes
      continue
    }
    if (entry.field !== 1) continue
    let hash: string | undefined
    let sequence = 0
    let state: string | undefined
    let message = ""
    const authors: { name: string; email: string }[] = []
    let timestamp: string | undefined
    let isTagged = false

    for (const field of readFields(expectBytes(entry))) {
      if (field.field === 1) {
        const hashBytes = readLengthDelimitedField(expectBytes(field), 1)
        if (hashBytes !== undefined) hash = encodeBase32(hashBytes)
      } else if (field.field === 2) {
        sequence = expectUint(field)
      } else if (field.field === 3) {
        const stateBytes = readLengthDelimitedField(expectBytes(field), 1)
        if (stateBytes !== undefined) state = encodeBase32(stateBytes)
      } else if (field.field === 4) {
        message = expectString(field)
      } else if (field.field === 6) {
        let name = ""
        let email = ""
        for (const authorField of readFields(expectBytes(field))) {
          if (authorField.field === 1) name = expectString(authorField)
          else if (authorField.field === 2) email = expectString(authorField)
        }
        authors.push({ name, email })
      } else if (field.field === 7) {
        timestamp = formatProtoTimestamp(expectBytes(field))
      } else if (field.field === 10) {
        isTagged = expectBool(field)
      }
    }

    if (hash === undefined || hash.length === 0) throw new Error("libatomic log entry returned no change hash")
    if (state === undefined || state.length === 0) throw new Error("libatomic log entry returned no state hash")
    if (timestamp === undefined) throw new Error("libatomic log entry returned no timestamp")
    entries.push({
      sequence,
      hash,
      state,
      message,
      ...(authors.length > 0 ? { authors } : {}),
      timestamp,
      is_tagged: isTagged,
    })
  }

  return { entries, nextCursor }
}
