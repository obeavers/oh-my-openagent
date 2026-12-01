import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { verifyCachedHookInventory } from "./hook-inventory-cache"

const dirs: string[] = []

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe("Codex Atomic hook inventory cache", () => {
  test("#given a passing hook inventory check #when repeated within TTL #then the cache avoids re-running and invalidates on config change or expiry", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "omo-codex-inv-cache-"))
    dirs.push(root)
    const codexHome = join(root, "codex")
    const stateRoot = join(root, "state")
    const bundle = join(root, "cli.js")
    const config = join(codexHome, "config.toml")
    await mkdir(codexHome, { recursive: true })
    await writeFile(bundle, "// cli\n")
    await writeFile(config, "model = 'gpt-6.2-astra'\n")

    let calls = 0
    let clock = 10_000
    const verify = async () => {
      calls++
    }

    // when: initial run + cached repeat
    const first = await verifyCachedHookInventory({
      repository: "/fixture/repo",
      bundle,
      verify,
      stateRoot,
      codexHome,
      ttlMs: 60_000,
      now: () => clock,
    })
    clock += 5_000
    const second = await verifyCachedHookInventory({
      repository: "/fixture/repo",
      bundle,
      verify,
      stateRoot,
      codexHome,
      ttlMs: 60_000,
      now: () => clock,
    })

    // then
    expect(first).toEqual({ cached: false })
    expect(second).toEqual({ cached: true })
    expect(calls).toBe(1)

    // when: config.toml mtime changes
    await writeFile(config, "model = 'gpt-6.2-astra'\n# updated\n")
    const future = new Date(Date.now() + 10_000)
    await utimes(config, future, future)
    const afterConfigChange = await verifyCachedHookInventory({
      repository: "/fixture/repo",
      bundle,
      verify,
      stateRoot,
      codexHome,
      ttlMs: 60_000,
      now: () => clock,
    })

    // then
    expect(afterConfigChange).toEqual({ cached: false })
    expect(calls).toBe(2)

    // when: TTL expires
    clock += 60_001
    const afterExpiry = await verifyCachedHookInventory({
      repository: "/fixture/repo",
      bundle,
      verify,
      stateRoot,
      codexHome,
      ttlMs: 60_000,
      now: () => clock,
    })

    // then
    expect(afterExpiry).toEqual({ cached: false })
    expect(calls).toBe(3)
  })

  test("#given a failing hook inventory check #when repeated #then the failure is never cached", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "omo-codex-inv-fail-"))
    dirs.push(root)
    let calls = 0
    const verify = async () => {
      calls++
      throw new Error("external recorder active")
    }

    // when / then
    await expect(
      verifyCachedHookInventory({
        repository: "/fixture/repo",
        bundle: join(root, "cli.js"),
        verify,
        stateRoot: root,
        codexHome: root,
      }),
    ).rejects.toThrow("external recorder active")
    await expect(
      verifyCachedHookInventory({
        repository: "/fixture/repo",
        bundle: join(root, "cli.js"),
        verify,
        stateRoot: root,
        codexHome: root,
      }),
    ).rejects.toThrow("external recorder active")
    expect(calls).toBe(2)
  })
})
