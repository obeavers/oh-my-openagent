import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadLibatomic, locateLibatomic, resolvePreflightRuntime, type LibatomicHost } from "./libatomic-loader"

const HOST: LibatomicHost = { platform: "darwin", arch: "arm64", nodeApiVersion: 9 }
const LIBRARY = Buffer.from("not a native library")
const DESCRIPTOR = Buffer.from("descriptor")
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function runtime(manifest: Record<string, unknown> | string | undefined, library: Uint8Array | undefined) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "libatomic-loader-")))
  roots.push(root)
  writeFileSync(join(root, "atomic"), "", { mode: 0o700 })
  if (library !== undefined) writeFileSync(join(root, "libatomic.dylib"), library)
  if (manifest !== undefined)
    writeFileSync(
      join(root, "libatomic-runtime.json"),
      typeof manifest === "string"
        ? manifest
        : JSON.stringify({
            schemaVersion: 1,
            version: "0.22.1",
            platform: "darwin",
            arch: "arm64",
            nodeApiVersion: 8,
            library: "libatomic.dylib",
            librarySha256: sha256(LIBRARY),
            descriptorSha256: sha256(DESCRIPTOR),
            ...manifest,
          }),
    )
  return root
}

const locate = (root: string, executable = join(root, "atomic")) =>
  locateLibatomic({ executable, version: "0.22.1", host: HOST })

describe("libatomic location", () => {
  test("#given a runtime that reports no Node-API version #when located #then it is unavailable instead of passing the version gate", async () => {
    // given
    const root = runtime({}, LIBRARY)
    const host = { ...HOST, nodeApiVersion: Number(undefined) }

    // when
    const located = await locateLibatomic({ executable: join(root, "atomic"), version: "0.22.1", host })

    // then
    expect(located.kind).toBe("unavailable")
    expect(located.kind === "unavailable" && located.reason).toContain("libatomic needs Node-API 8")
  })

  test("#given a runtime directory with a matching manifest #when located through a command symlink #then the library next to the real executable is found", async () => {
    // given
    const root = runtime({}, LIBRARY)
    const bin = realpathSync.native(mkdtempSync(join(tmpdir(), "libatomic-bin-")))
    roots.push(bin)
    symlinkSync(join(root, "atomic"), join(bin, "atomic"))

    // when
    const located = await locate(root, join(bin, "atomic"))

    // then
    expect(located).toEqual({
      kind: "found",
      library: join(root, "libatomic.dylib"),
      descriptorSha256: sha256(DESCRIPTOR),
    })
  })

  test("#given a symlinked library inside the runtime directory #when located #then it is rejected as unavailable", async () => {
    // given
    const root = runtime({}, undefined)
    const outside = realpathSync.native(mkdtempSync(join(tmpdir(), "libatomic-outside-")))
    roots.push(outside)
    const target = join(outside, "libatomic.dylib")
    writeFileSync(target, LIBRARY)
    symlinkSync(target, join(root, "libatomic.dylib"))

    // when
    const located = await locate(root)

    // then
    expect(located.kind).toBe("unavailable")
    expect(located).toMatchObject({ reason: expect.stringContaining("must be a regular file") })
  })

  test.each([
    ["no manifest", undefined, LIBRARY, "libatomic-runtime.json not found"],
    ["a manifest that is not JSON", "{", LIBRARY, "not valid JSON"],
    ["an unknown manifest schema", { schemaVersion: 2 }, LIBRARY, "not a supported libatomic manifest"],
    ["another release", { version: "0.23.0" }, LIBRARY, "libatomic 0.23.0 does not match atomic 0.22.1"],
    ["another platform", { platform: "linux", arch: "x64" }, LIBRARY, "libatomic targets linux-x64"],
    ["a newer Node-API", { nodeApiVersion: 10 }, LIBRARY, "libatomic needs Node-API 10"],
    ["a library path outside the runtime", { library: "../libatomic.dylib" }, LIBRARY, "outside"],
    ["a missing library", {}, undefined, "is missing"],
    ["a library with another checksum", {}, Buffer.from("tampered"), "does not match the checksum"],
  ] as const)(
    "#given %s #when located #then it is unavailable with that reason",
    async (_name, manifest, library, reason) => {
      // given
      const root = runtime(manifest, library)

      // when
      const located = await locate(root)

      // then
      expect(located.kind).toBe("unavailable")
      expect(located).toMatchObject({ reason: expect.stringContaining(reason) })
    },
  )
})

describe("libatomic load", () => {
  const found = { kind: "found", library: "/runtime/libatomic.dylib", descriptorSha256: sha256(DESCRIPTOR) } as const
  const addon = { call: async () => Buffer.alloc(0), descriptor: () => DESCRIPTOR }

  test("#given a file that is not a Node-API addon #when loaded with the runtime loader #then the loader's reason is returned instead of thrown", async () => {
    // given
    const root = runtime({}, LIBRARY)
    const located = await locate(root)
    if (located.kind !== "found") throw new Error("fixture not located")

    // when
    const loaded = loadLibatomic(located)

    // then
    expect(loaded.kind).toBe("unavailable")
    expect(loaded).toMatchObject({ reason: expect.stringContaining("libatomic failed to load: ") })
  })

  test("#given an addon with the call and descriptor exports #when loaded #then it is returned", () => {
    // when
    const loaded = loadLibatomic(found, (module) => {
      module.exports = addon
    })

    // then
    expect(loaded).toEqual({ kind: "loaded", addon, library: found.library })
  })

  test.each([
    ["no exports", {}, "without the call and descriptor exports"],
    ["another descriptor", { ...addon, descriptor: () => Buffer.from("other") }, "descriptor does not match"],
    [
      "a throwing descriptor",
      {
        ...addon,
        descriptor: () => {
          throw new Error("native panic")
        },
      },
      "descriptor failed: native panic",
    ],
  ])("#given an addon with %s #when loaded #then it is unavailable", (_name, exports, reason) => {
    // when
    const loaded = loadLibatomic(found, (module) => {
      module.exports = exports
    })

    // then
    expect(loaded).toMatchObject({ kind: "unavailable", reason: expect.stringContaining(reason) })
  })

  test("#given a failing preflight probe #when loaded #then dlopen is skipped and unavailable is returned", () => {
    // given
    let dlopenCalls = 0
    // when
    const loaded = loadLibatomic(
      found,
      () => {
        dlopenCalls += 1
      },
      () => ({ ok: false, reason: "libatomic failed to load: preflight terminated by signal SIGSEGV" }),
    )
    // then
    expect(dlopenCalls).toBe(0)
    expect(loaded).toMatchObject({ kind: "unavailable", reason: expect.stringContaining("SIGSEGV") })
  })
})

describe("libatomic preflight runtime", () => {
  test("#given a compiled Bun executable matching process.execPath #when resolved #then it is accepted with BUN_BE_BUN=1", () => {
    // given
    const compiled = "/Users/dev/.omo/binary-runtime/0.0.0-omob.abc/omo"

    // when
    const resolved = resolvePreflightRuntime(compiled, {
      currentExecPath: compiled,
      versions: { bun: "1.4.5" },
      env: { PATH: "/usr/bin" },
    })

    // then
    expect(resolved).toEqual({
      ok: true,
      execPath: compiled,
      env: { PATH: "/usr/bin", BUN_BE_BUN: "1" },
    })
  })

  test("#given an unrelated executable under Bun #when resolved #then it is rejected", () => {
    // when
    const resolved = resolvePreflightRuntime("/usr/bin/python3", {
      currentExecPath: "/Users/dev/.omo/binary-runtime/0.0.0-omob.abc/omo",
      versions: { bun: "1.4.5" },
      env: {},
    })

    // then
    expect(resolved).toEqual({
      ok: false,
      reason: "libatomic failed to load: preflight requires a Node or Bun runtime executable (got python3)",
    })
  })

  test("#given a non-Bun executable with a non-JS basename #when resolved #then it is rejected", () => {
    // given
    const custom = "/opt/bin/custom-host"

    // when
    const resolved = resolvePreflightRuntime(custom, {
      currentExecPath: custom,
      versions: { node: "24.0.0" },
      env: {},
    })

    // then
    expect(resolved).toEqual({
      ok: false,
      reason: "libatomic failed to load: preflight requires a Node or Bun runtime executable (got custom-host)",
    })
  })
})
