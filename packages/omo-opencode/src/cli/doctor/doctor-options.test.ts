import { expect, test } from "bun:test"
import { fileURLToPath } from "node:url"

test("doctor rejects the removed journal discard option as unknown", async () => {
  // given
  const cli = fileURLToPath(new URL("../index.ts", import.meta.url))
  const removed = "--discard-atomic-recording"

  // when
  const process = Bun.spawn([globalThis.process.execPath, cli, "doctor", removed, "opencode:1"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  })
  const [exit, error] = await Promise.all([process.exited, new Response(process.stderr).text()])

  // then
  expect(exit).toBe(1)
  expect(error).toContain(`unknown option '${removed}'`)
})
