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

  test("#given a compaction packet that no longer fits beside the pointer #when serializing the turn #then the packet is delivered first", () => {
    // given
    const packet = `<atomic-compaction-packet>\n${"p".repeat(2300)}\n</atomic-compaction-packet>`
    const contextPath = `/fixture/${"c".repeat(1800)}/context.md`

    // when
    const output = serializeAtomicPointer({
      sessionId: "fixture",
      recording: "recording_owner_unknown",
      contextPath,
      stale: false,
      packet,
    })

    // then
    expect(Buffer.byteLength(output, "utf8")).toBeLessThanOrEqual(4096)
    expect(JSON.parse(output).hookSpecificOutput.additionalContext).toBe(packet)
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
