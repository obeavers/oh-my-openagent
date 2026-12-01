import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtemp, readdir, realpath, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openAtomicOpLedger } from "./op-ledger"

let directory = ""
beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), "op-ledger-")))
})
afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

describe("openAtomicOpLedger", () => {
  test("#given multiple parallel appends for the same repository and session #when they race #then every appended op ID is preserved with zero lost updates", async () => {
    // given
    const key = { repository: "/repo/concurrent", sessionId: "ses_concurrent" }
    const count = 24
    const expectedIds = Array.from({ length: count }, (_, index) => `OP_${String(index).padStart(3, "0")}`)

    // when
    await Promise.all(
      expectedIds.map((id) => {
        const handle = openAtomicOpLedger(directory, key)
        return handle.append([id])
      }),
    )

    // then
    const stored = await openAtomicOpLedger(directory, key).read()
    expect(stored).toHaveLength(count)
    expect([...stored].sort()).toEqual(expectedIds)
    const files = await readdir(directory)
    expect(files.filter((name) => name.endsWith(".lock"))).toEqual([])
    expect(files.filter((name) => name.endsWith(".tmp"))).toEqual([])
  })

  test("#given a stale sibling lock file older than 15 seconds #when appending #then it cleans up the stale lock and writes the op ID", async () => {
    // given
    const key = { repository: "/repo/stale", sessionId: "ses_stale" }
    const name = createHash("sha256")
      .update(JSON.stringify([key.repository, key.sessionId]))
      .digest("hex")
    const lockPath = join(directory, `${name}.json.lock`)
    await writeFile(lockPath, JSON.stringify({ pid: 999999, timestamp: Date.now() - 30_000 }), "utf8")
    const staleDate = new Date(Date.now() - 20_000)
    await utimes(lockPath, staleDate, staleDate)

    // when
    const ledger = openAtomicOpLedger(directory, key)
    await ledger.append(["OP_AFTER_STALE"])

    // then
    expect(await ledger.read()).toEqual(["OP_AFTER_STALE"])
    const files = await readdir(directory)
    expect(files.filter((entry) => entry.endsWith(".lock"))).toEqual([])
  })
})
