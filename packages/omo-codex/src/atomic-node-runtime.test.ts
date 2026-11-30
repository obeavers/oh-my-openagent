import { describe, expect, test } from "bun:test"
import { supportsAtomicSqlite } from "../plugin/components/atomic/src/node-runtime"

describe("supportsAtomicSqlite", () => {
  test.each([
    ["20.18.0", false],
    ["22.12.0", false],
    ["22.13.0", true],
    ["22.22.3", true],
    ["24.1.0", true],
  ])("#given Node.js %s without Bun #when the Atomic runtime is checked #then support is %p", (node, expected) => {
    expect(supportsAtomicSqlite({ node })).toBe(expected)
  })

  test("#given an old Node.js version string under Bun #when the Atomic runtime is checked #then bun:sqlite makes it supported", () => {
    expect(supportsAtomicSqlite({ node: "20.0.0", bun: "1.4.4" })).toBe(true)
  })
})
