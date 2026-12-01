import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  boolField,
  encodeBase32,
  expectBool,
  expectBytes,
  expectDoubleLE,
  expectString,
  expectUint,
  lengthDelimitedField,
  readFields,
  readLengthDelimitedField,
  stringField,
  varintField,
} from "./protobuf-wire"

const hex = (text: string) => Buffer.from(text.replaceAll(" ", ""), "hex")

describe("protobuf wire fields", () => {
  test.each([
    [1, Buffer.from("abc"), "0a 03 61 62 63"],
    [9, Buffer.from([0x0a, 0x01, 0x7b]), "4a 03 0a 01 7b"],
    [16, Buffer.alloc(0), "82 01 00"],
    [1, Buffer.alloc(200, 0x61), `0a c8 01 ${"61".repeat(200)}`],
  ])("#given field %i #when encoded #then the bytes follow the protobuf encoding rules", (field, payload, expected) => {
    // when
    const encoded = lengthDelimitedField(field, payload)

    // then
    expect(encoded.toString("hex")).toBe(hex(expected).toString("hex"))
  })

  test("#given varint, bool, and string encoders #when encoded and read back #then every typed field round-trips", () => {
    // given
    const doubleBuf = Buffer.alloc(8)
    doubleBuf.writeDoubleLE(1.25, 0)
    const message = Buffer.concat([
      varintField(1, 150),
      boolField(2, true),
      boolField(3, false),
      stringField(4, "hello"),
      Buffer.concat([Buffer.from([0x29]), doubleBuf]),
    ])

    // when
    const fields = readFields(message)

    // then
    const [f0, f1, f2, f3, f4] = fields
    expect(fields).toHaveLength(5)
    if (!f0 || !f1 || !f2 || !f3 || !f4) throw new Error("expected 5 fields")
    expect(expectUint(f0)).toBe(150)
    expect(expectBool(f1)).toBe(true)
    expect(expectBool(f2)).toBe(false)
    expect(expectString(f3)).toBe("hello")
    expect(expectDoubleLE(f4)).toBe(1.25)
  })

  test("#given varint, fixed64 and fixed32 fields around the target #when read #then only the target payload returns", () => {
    // given
    const message = hex("08 96 01  11 01 02 03 04 05 06 07 08  1d 01 02 03 04  2a 02 68 69  58 01")

    // when
    const found = readLengthDelimitedField(message, 5)
    const fields = readFields(message)

    // then
    expect(found?.toString("utf8")).toBe("hi")
    expect(readLengthDelimitedField(message, 6)).toBeUndefined()
    expect(fields.map((f) => [f.field, f.wireType])).toEqual([
      [1, 0],
      [2, 1],
      [3, 5],
      [5, 2],
      [11, 0],
    ])
  })

  test("#given mismatched wire types #when typed readers inspect them #then they reject instead of coercing", () => {
    // given
    const [varintEntry, stringEntry] = readFields(Buffer.concat([varintField(1, 7), stringField(2, "x")]))
    if (!varintEntry || !stringEntry) throw new Error("expected 2 fields")

    // then
    expect(() => expectBytes(varintEntry)).toThrow("expected length-delimited")
    expect(() => expectDoubleLE(varintEntry)).toThrow("expected fixed64")
    expect(() => expectUint(stringEntry)).toThrow("expected varint")
  })

  test.each([
    ["", ""],
    ["66", "MY"],
    ["666f", "MZXQ"],
    ["666f6f", "MZXW6"],
    ["666f6f62", "MZXW6YQ"],
    ["666f6f6261", "MZXW6YTB"],
    ["666f6f626172", "MZXW6YTBOI"],
    [
      "01116b0c51ad4beb8cbbc151391e7b4fb1e81517db9f5686a11e2b52269147ce",
      "AEIWWDCRVVF6XDF3YFITSHT3J6Y6QFIX3OPVNBVBDYVVEJURI7HA",
    ],
  ])("#given raw bytes %s #when base32-encoded #then it matches unpadded RFC 4648 uppercase", (inputHex, expected) => {
    // when
    const encoded = encodeBase32(Buffer.from(inputHex, "hex"))

    // then
    expect(encoded).toBe(expected)
  })

  test("#given the QueryGraph reply captured from libatomic 0.22.1 #when plan_result is read #then it is the CLI document", () => {
    // given
    const fixtures = join(import.meta.dirname, "../__fixtures__/libatomic-0.22.1")
    const reply = hex(readFileSync(join(fixtures, "query-graph-plan-reply.hex"), "utf8").trim())
    const cli = JSON.parse(readFileSync(join(fixtures, "query-plan-cli.json"), "utf8"))

    // when
    const result = JSON.parse(readLengthDelimitedField(reply, 5)?.toString("utf8") ?? "null")

    // then
    expect(result.nodes).toEqual(cli.nodes)
    expect(result.edges).toEqual(cli.edges)
  })

  test.each([
    ["a length past the end", "0a 05 61"],
    ["an unterminated varint", "0a 81"],
    ["an overlong varint", "08 80 80 80 80 80 80 80 80 80 80 01"],
    ["an overflowed 10-byte varint", "08 80 80 80 80 80 80 80 80 80 02"],
    ["field tag zero", "00 01"],
    ["a cut fixed64 field", "11 01 02"],
    ["a cut fixed32 field", "1d 01 02"],
    ["a group wire type", "0b"],
  ])("#given %s #when read #then the message is rejected", (_name, bytes) => {
    // when
    const read = () => readLengthDelimitedField(hex(bytes), 1)

    // then
    expect(read).toThrow()
  })
})
