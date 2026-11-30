const LENGTH_DELIMITED = 2
const MAX_VARINT_BYTES = 10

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

export function lengthDelimitedField(field: number, payload: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from([...varint(field * 8 + LENGTH_DELIMITED), ...varint(payload.length)]), payload])
}

/**
 * Scans the top-level fields of a protobuf message and returns the payload of the last
 * length-delimited occurrence of `field`. Every other field is skipped without being decoded.
 */
export function readLengthDelimitedField(message: Uint8Array, field: number): Buffer | undefined {
  let offset = 0
  let found: Buffer | undefined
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
    if (wireType === 0) readVarint(false)
    else if (wireType === 1) {
      if (offset + 8 > message.length) throw new Error("truncated protobuf field")
      offset += 8
    } else if (wireType === 5) {
      if (offset + 4 > message.length) throw new Error("truncated protobuf field")
      offset += 4
    } else if (wireType === LENGTH_DELIMITED) {
      const length = readVarint(true)
      const end = offset + length
      if (!Number.isSafeInteger(end) || end < offset || end > message.length) {
        throw new Error("truncated protobuf field")
      }
      if (Math.floor(tag / 8) === field) found = Buffer.from(message.subarray(offset, end))
      offset = end
    } else throw new Error(`unsupported protobuf wire type ${wireType}`)
  }
  if (offset !== message.length) throw new Error("truncated protobuf field")
  return found
}
