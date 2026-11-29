import { describe, expect, test } from "bun:test"
import { serializeAtomicPointer } from "./hook-output"

describe("Atomic Codex pointer", () => {
  test("#given a Unicode path with JSON delimiters #when serializing the pointer #then the wire output stays within 4096 bytes", () => {
    // given
    const contextPath = `/fixture/${'日本😀\\"'.repeat(80)}/context.md`

    // when
    const output = serializeAtomicPointer({
      sessionId: "fixture",
      recording: "recording_owner_unknown",
      contextPath,
      stale: true,
    })

    // then
    expect(Buffer.byteLength(output, "utf8")).toBeLessThanOrEqual(4096)
    expect(output.endsWith("\n")).toBe(true)
    const wire = JSON.parse(output)
    expect(wire.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit")
    expect(wire.hookSpecificOutput.additionalContext).toContain(JSON.stringify(contextPath))
  })

  test("#given a path that exceeds the wire budget #when serializing the pointer #then no partial JSON is emitted", () => {
    // given
    const contextPath = `/fixture/${"🎋".repeat(1100)}/context.md`

    // when
    const output = serializeAtomicPointer({
      sessionId: "fixture",
      recording: "disabled",
      contextPath,
      stale: false,
    })

    // then
    expect(output).toBe("")
  })
})
