import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AtomicError } from "./errors"
import { createAtomicMutationLock } from "./mutation-lock"
import { workspaceRoots } from "./workspace-paths"

let root = ""
let home = ""
let repository = ""

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "atomic-mutation-lock-")))
  home = join(root, "home")
  repository = join(root, "repo")
  await mkdir(home, { recursive: true })
  await mkdir(repository, { recursive: true })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe("createAtomicMutationLock", () => {
  test("#given an aborted signal #when acquiring the lock #then it throws AtomicError cancelled", async () => {
    // given
    const acquire = await createAtomicMutationLock({ home, repository })
    const controller = new AbortController()
    controller.abort()

    // when
    const error = await acquire({ timeoutMs: 500, signal: controller.signal }).catch((caught: unknown) => caught)

    // then
    expect(error).toBeInstanceOf(AtomicError)
    expect((error as AtomicError).code).toBe("cancelled")
  })

  test("#given a held lock and a waiting caller that aborts #when abort fires #then the waiter rejects with AtomicError cancelled", async () => {
    // given
    const acquire = await createAtomicMutationLock({ home, repository })
    const release = await acquire({ timeoutMs: 500 })
    const controller = new AbortController()

    try {
      // when
      const waiting = acquire({ timeoutMs: 2000, signal: controller.signal }).catch((caught: unknown) => caught)
      setTimeout(() => controller.abort(), 30)
      const error = await waiting

      // then
      expect(error).toBeInstanceOf(AtomicError)
      expect((error as AtomicError).code).toBe("cancelled")
    } finally {
      release()
    }
  })

  test("#given a held lock #when release is called twice #then the second call is an idempotent no-op and lock file is 0600 on POSIX", async () => {
    // given
    const acquire = await createAtomicMutationLock({ home, repository })
    const release = await acquire({ timeoutMs: 500 })
    const { lock } = await workspaceRoots({ home, repository })

    // when
    release()
    release()

    // then: lock can be re-acquired cleanly and file mode is 0o600 on POSIX
    const reacquired = await acquire({ timeoutMs: 500 })
    reacquired()
    if (process.platform !== "win32") {
      const info = await lstat(join(lock, "mutation.sqlite"))
      expect(info.mode & 0o777).toBe(0o600)
    }
  })
})
