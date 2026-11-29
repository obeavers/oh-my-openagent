import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OmoAtomicSettingsSchema } from "@oh-my-opencode/omo-config-core"
import { createAtomicClient } from "./client"
import { resolveAtomicWorkspaceForCwd } from "./workspace-resolve"
import { workspaceFixture } from "./workspace-test-fixture"

test("resolves a nested cwd only while its registered sandbox ownership matches", async () => {
  // given
  const fixture = await workspaceFixture()
  try {
    const { descriptor } = await fixture.prepare()
    const cwd = join(descriptor.sandbox_dir, "nested")
    await mkdir(cwd)
    let reportedRoot = descriptor.sandbox_dir
    const client = createAtomicClient({
      executable: "/test/atomic",
      environment: {},
      version: { major: 0, minor: 22, patch: 1, text: "0.22.1" },
      spawn: async ({ cwd, args }) => {
        expect(cwd).toBe(descriptor.sandbox_dir)
        expect(args).toEqual(["status", "--json"])
        return {
          kind: "exited",
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            schema_version: 1,
            repository_root: reportedRoot,
            view: descriptor.view,
            state: descriptor.base_state,
            clean: true,
            needs_reindex: false,
            stale_index_count: 0,
            entries: [],
          }),
        }
      },
    })
    const query = { home: fixture.home, cwd, client }

    // when
    const resolved = await resolveAtomicWorkspaceForCwd(query)

    // then
    expect(resolved).toMatchObject({ kind: "registered", descriptor })
    reportedRoot = fixture.repository
    const refused = { kind: "not_registered", sandbox: true }
    expect(await resolveAtomicWorkspaceForCwd(query)).toEqual(refused)
    reportedRoot = descriptor.sandbox_dir
    const other = join(fixture.temp, "unregistered")
    await mkdir(other)
    await writeFile(
      join(other, ".atomic-sandbox"),
      JSON.stringify({
        canonical: descriptor.repository_root,
        view: descriptor.view,
      }),
    )
    expect(await resolveAtomicWorkspaceForCwd({ ...query, cwd: other })).toEqual(refused)
    const missingMarker = join(other, "0".repeat(64), descriptor.workspace_id, "tree", "nested")
    await mkdir(missingMarker, { recursive: true })
    expect(await resolveAtomicWorkspaceForCwd({ ...query, cwd: missingMarker })).toEqual(refused)
    expect(await resolveAtomicWorkspaceForCwd({ ...query, cwd: fixture.repository })).toEqual({
      kind: "not_registered",
      sandbox: false,
    })
    const marker = join(descriptor.base_dir, ".omo-isolation-owner.json")
    await writeFile(marker, `${await readFile(marker, "utf8")}\n`)
    expect(await resolveAtomicWorkspaceForCwd(query)).toEqual(refused)
  } finally {
    await fixture.dispose()
  }
})

test("resolves registered sandbox inside a custom sandboxRoot", async () => {
  const customRoot = await realpath(await mkdtemp(join(tmpdir(), "atomic-custom-sb-")))
  const fixture = await workspaceFixture({
    isolation: { ...OmoAtomicSettingsSchema.parse({}).isolation, sandbox_root: customRoot },
  })
  try {
    const { descriptor } = await fixture.prepare()
    const resolved = await resolveAtomicWorkspaceForCwd({
      home: fixture.home,
      cwd: descriptor.sandbox_dir,
      sandboxRoot: customRoot,
      client: fixture.client,
    })
    expect(resolved).toMatchObject({ kind: "registered", descriptor })
    expect(
      await resolveAtomicWorkspaceForCwd({
        home: fixture.home,
        cwd: join(customRoot, "unregistered-dir"),
        sandboxRoot: customRoot,
        client: fixture.client,
      }),
    ).toEqual({ kind: "not_registered", sandbox: true })
  } finally {
    await fixture.dispose()
    await rm(customRoot, { recursive: true, force: true })
  }
})
