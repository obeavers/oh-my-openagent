import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { lengthDelimitedField, readLengthDelimitedField } from "./protobuf-wire"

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

  test("#given varint, fixed64 and fixed32 fields around the target #when read #then only the target payload returns", () => {
    // given
    const message = hex("08 96 01  11 01 02 03 04 05 06 07 08  1d 01 02 03 04  2a 02 68 69  58 01")

    // when
    const found = readLengthDelimitedField(message, 5)

    // then
    expect(found?.toString("utf8")).toBe("hi")
    expect(readLengthDelimitedField(message, 6)).toBeUndefined()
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
    ["a group wire type", "0b"],
  ])("#given %s #when read #then the message is rejected", (_name, bytes) => {
    // when
    const read = () => readLengthDelimitedField(hex(bytes), 1)

    // then
    expect(read).toThrow()
  })
})
