import { expectBytes, expectString, expectUint, readFields, readLengthDelimitedField } from "./protobuf-wire"

function decodeKgNode(payload: Uint8Array): Record<string, unknown> {
  let id = ""
  const types: string[] = []
  let label = ""
  let summary: string | undefined
  let source = ""
  let metadata: Record<string, unknown> | undefined

  for (const entry of readFields(payload)) {
    switch (entry.field) {
      case 1:
        id = expectString(entry)
        break
      case 2:
        types.push(expectString(entry))
        break
      case 3:
        label = expectString(entry)
        break
      case 4: {
        const text = expectString(entry)
        if (text.length > 0) summary = text
        break
      }
      case 6:
        source = expectString(entry)
        break
      case 7: {
        const raw = expectString(entry)
        if (raw.length > 0) {
          const parsed: unknown = JSON.parse(raw)
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            throw new Error("libatomic KGNode metadata is not a JSON object")
          }
          metadata = parsed as Record<string, unknown>
        }
        break
      }
      default:
        break
    }
  }

  return {
    id,
    types,
    label,
    ...(summary !== undefined ? { summary } : {}),
    source,
    ...(metadata !== undefined ? { metadata } : {}),
  }
}

export function decodeQuerySearchResponse(reply: Uint8Array): string {
  const nodes: Record<string, unknown>[] = []
  for (const entry of readFields(reply)) {
    if (entry.field === 1) nodes.push(decodeKgNode(expectBytes(entry)))
  }
  return JSON.stringify(nodes)
}

export function decodeContentResult(reply: Uint8Array): string {
  const payload = readLengthDelimitedField(reply, 13)
  if (payload === undefined || payload.length === 0) {
    return JSON.stringify({ matches: [], total_matches: 0, dir_facets: [] })
  }
  const matches: {
    path: string
    line_number: number
    line_content: string
    byte_offset: number
    submatch_start: number
    submatch_end: number
  }[] = []
  let totalMatches = 0
  const dirFacets: [string, number][] = []

  for (const entry of readFields(payload)) {
    if (entry.field === 1) {
      let path = ""
      let lineNumber = 0
      let lineContent = ""
      let byteOffset = 0
      let submatchStart = 0
      let submatchEnd = 0
      for (const field of readFields(expectBytes(entry))) {
        if (field.field === 1) path = expectString(field)
        else if (field.field === 2) lineNumber = expectUint(field)
        else if (field.field === 3) lineContent = expectString(field)
        else if (field.field === 4) byteOffset = expectUint(field)
        else if (field.field === 5) submatchStart = expectUint(field)
        else if (field.field === 6) submatchEnd = expectUint(field)
      }
      matches.push({
        path,
        line_number: lineNumber,
        line_content: lineContent,
        byte_offset: byteOffset,
        submatch_start: submatchStart,
        submatch_end: submatchEnd,
      })
    } else if (entry.field === 2) {
      totalMatches = expectUint(entry)
    } else if (entry.field === 3) {
      let path = ""
      let count = 0
      for (const field of readFields(expectBytes(entry))) {
        if (field.field === 1) path = expectString(field)
        else if (field.field === 2) count = expectUint(field)
      }
      dirFacets.push([path, count])
    }
  }
  return JSON.stringify({ matches, total_matches: totalMatches, dir_facets: dirFacets })
}

export function decodeCallersResponse(reply: Uint8Array): string {
  const callers: { path: string; name: string; line: number; summary: string }[] = []
  for (const entry of readFields(reply)) {
    if (entry.field !== 12) continue
    let path = ""
    let name = ""
    let line = 0
    let summary = ""
    for (const field of readFields(expectBytes(entry))) {
      if (field.field === 1) path = expectString(field)
      else if (field.field === 2) name = expectString(field)
      else if (field.field === 3) line = expectUint(field)
      else if (field.field === 4) summary = expectString(field)
    }
    callers.push({ path, name, line, summary })
  }
  return JSON.stringify(callers)
}

export function decodeNeighborsResponse(reply: Uint8Array): string {
  const nodes: Record<string, unknown>[] = []
  const edges: { from_id: string; to_id: string; kind: string }[] = []
  for (const entry of readFields(reply)) {
    if (entry.field === 1) {
      nodes.push(decodeKgNode(expectBytes(entry)))
    } else if (entry.field === 2) {
      let fromId = ""
      let toId = ""
      let kind = ""
      for (const field of readFields(expectBytes(entry))) {
        if (field.field === 1) fromId = expectString(field)
        else if (field.field === 2) toId = expectString(field)
        else if (field.field === 3) kind = expectString(field)
      }
      edges.push({ from_id: fromId, to_id: toId, kind })
    }
  }
  return JSON.stringify({ nodes, edges })
}
