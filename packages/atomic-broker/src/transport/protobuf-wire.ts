const VARINT = 0
const FIXED64 = 1
const LENGTH_DELIMITED = 2
const FIXED32 = 5
const MAX_VARINT_BYTES = 10
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"

export type ProtobufField =
  | { readonly field: number; readonly wireType: 0; readonly value: number }
  | { readonly field: number; readonly wireType: 1; readonly value: Buffer }
  | { readonly field: number; readonly wireType: 2; readonly value: Buffer }
  | { readonly field: number; readonly wireType: 5; readonly value: Buffer }

function varint(value: number): number[] {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`invalid protobuf varint ${value}`)
  const bytes: number[] = []
  let rest = value
  do {
    const low = rest % 128
    rest = Math.floor(rest / 128)
    bytes.push(rest > 0 ? low | 0x80 : low)
  } while (rest > 0)
  return bytes
}

function fieldTag(field: number, wireType: number): number[] {
  if (!Number.isSafeInteger(field) || field <= 0) throw new Error(`invalid protobuf field ${field}`)
  return varint(field * 8 + wireType)
}

export function varintField(field: number, value: number): Buffer {
  return Buffer.from([...fieldTag(field, VARINT), ...varint(value)])
}

export function boolField(field: number, value: boolean): Buffer {
  return varintField(field, value ? 1 : 0)
}

export function lengthDelimitedField(field: number, payload: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from([...fieldTag(field, LENGTH_DELIMITED), ...varint(payload.length)]), payload])
}

export function stringField(field: number, value: string): Buffer {
  return lengthDelimitedField(field, Buffer.from(value, "utf8"))
}

/** Encodes bytes as uppercase unpadded RFC 4648 Base32 (Atomic's hash presentation). */
export function encodeBase32(bytes: Uint8Array): string {
  let out = ""
  let bits = 0
  let value = 0
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      out += BASE32_ALPHABET[(value >>> bits) & 0x1f]
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 0x1f]
  return out
}

/** Decodes every top-level field of a protobuf message and rejects truncated or malformed wire bytes. */
export function readFields(message: Uint8Array): ProtobufField[] {
  let offset = 0
  const fields: ProtobufField[] = []
  const readVarint = (requireSafeInt: boolean): number => {
    let value = 0
    let scale = 1
    for (let count = 0; count < MAX_VARINT_BYTES; count++) {
      const byte = message[offset++]
      if (byte === undefined) throw new Error("truncated protobuf varint")
      if (count === MAX_VARINT_BYTES - 1 && (byte & 0xfe) !== 0) {
        throw new Error("overflowed protobuf varint")
      }
      value += (byte & 0x7f) * scale
      if ((byte & 0x80) === 0) {
        if (requireSafeInt && (!Number.isSafeInteger(value) || value < 0)) {
          throw new Error("protobuf varint exceeds safe integer range")
        }
        return value
      }
      scale *= 128
    }
    throw new Error("overlong protobuf varint")
  }
  while (offset < message.length) {
    const tag = readVarint(true)
    if (tag === 0) throw new Error("invalid protobuf field tag 0")
    const wireType = tag % 8
    const field = Math.floor(tag / 8)
    if (field <= 0) throw new Error("invalid protobuf field tag 0")
    if (wireType === VARINT) {
      fields.push({ field, wireType: 0, value: readVarint(false) })
    } else if (wireType === FIXED64) {
      if (offset + 8 > message.length) throw new Error("truncated protobuf field")
      fields.push({ field, wireType: 1, value: Buffer.from(message.subarray(offset, offset + 8)) })
      offset += 8
    } else if (wireType === FIXED32) {
      if (offset + 4 > message.length) throw new Error("truncated protobuf field")
      fields.push({ field, wireType: 5, value: Buffer.from(message.subarray(offset, offset + 4)) })
      offset += 4
    } else if (wireType === LENGTH_DELIMITED) {
      const length = readVarint(true)
      const end = offset + length
      if (!Number.isSafeInteger(end) || end < offset || end > message.length) {
        throw new Error("truncated protobuf field")
      }
      fields.push({ field, wireType: 2, value: Buffer.from(message.subarray(offset, end)) })
      offset = end
    } else {
      throw new Error(`unsupported protobuf wire type ${wireType}`)
    }
  }
  if (offset !== message.length) throw new Error("truncated protobuf field")
  return fields
}

/**
 * Scans the top-level fields of a protobuf message and returns the payload of the last
 * length-delimited occurrence of `field`. Every other field is skipped without being decoded.
 */
export function readLengthDelimitedField(message: Uint8Array, field: number): Buffer | undefined {
  let found: Buffer | undefined
  for (const entry of readFields(message)) {
    if (entry.field === field && entry.wireType === LENGTH_DELIMITED) found = entry.value
  }
  return found
}

export function expectBytes(entry: ProtobufField): Buffer {
  if (entry.wireType !== LENGTH_DELIMITED) {
    throw new Error(`protobuf field ${entry.field} expected length-delimited wire type, got ${entry.wireType}`)
  }
  return entry.value
}

export function expectString(entry: ProtobufField): string {
  return expectBytes(entry).toString("utf8")
}

export function expectUint(entry: ProtobufField): number {
  if (entry.wireType !== VARINT) {
    throw new Error(`protobuf field ${entry.field} expected varint wire type, got ${entry.wireType}`)
  }
  if (!Number.isSafeInteger(entry.value) || entry.value < 0) {
    throw new Error(`protobuf field ${entry.field} exceeds safe integer range`)
  }
  return entry.value
}

export function expectBool(entry: ProtobufField): boolean {
  return expectUint(entry) !== 0
}

export function expectDoubleLE(entry: ProtobufField): number {
  if (entry.wireType !== FIXED64) {
    throw new Error(`protobuf field ${entry.field} expected fixed64 wire type, got ${entry.wireType}`)
  }
  return entry.value.readDoubleLE(0)
}
