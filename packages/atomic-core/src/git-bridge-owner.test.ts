import { afterEach, describe, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AtomicClient } from "./client"
import { AtomicError } from "./errors"
import { requireOwnedGitDraft } from "./git-bridge-owner"
import { workspaceRoots } from "./workspace-paths"

const STATE_A = "A".repeat(52)
const HASH_A = "B".repeat(52)
const CHILD_ID = `atomic-${"1".repeat(32)}`
const RUN_ID = "team-run-1"
const RUN_VIEW = `omo-run-${RUN_ID}`
const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function makeLayout() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "atomic-core-git-bridge-owner-")))
  tempDirs.push(root)
  const home = join(root, "home")
  const repository = join(root, "repo")
  await mkdir(home, { recursive: true })
  await mkdir(repository, { recursive: true })
  const roots = await workspaceRoots({ home, repository })
  await mkdir(roots.state, { recursive: true })
  await mkdir(roots.sandboxes, { recursive: true })
  return { home, repository, roots }
}

async function writeRunFixture(
  layout: Awaited<ReturnType<typeof makeLayout>>,
  overrides: {
    readonly completed?: boolean
    readonly settling?: string
    readonly expectedChildren?: number
    readonly files?: readonly (readonly [string, string])[]
    readonly omitMarker?: boolean
    readonly wrongCanonical?: boolean
  } = {},
) {
  const base = join(layout.roots.sandboxes, RUN_VIEW)
  const tree = join(base, "tree")
  await mkdir(tree, { recursive: true })
  const fileContent = "hello\n"
  const fileDigest = `file:0:${createHash("sha256").update(fileContent).digest("hex")}`
  await writeFile(join(tree, "file.txt"), fileContent)
  if (!overrides.omitMarker) {
    await writeFile(
      join(tree, ".atomic-sandbox"),
      JSON.stringify({
        canonical: overrides.wrongCanonical ? "/other/repo" : layout.repository,
        view: RUN_VIEW,
      }),
    )
  }
  const runRecord = {
    id: RUN_ID,
    owner: "lead-session",
    intent: "REPO::lead::1",
    lead: "dev",
    state: STATE_A,
    fork: STATE_A,
    promotion: "manual",
    ...(overrides.completed !== undefined ? { completed: overrides.completed } : {}),
    ...(overrides.settling !== undefined ? { settling: overrides.settling } : {}),
    ...(overrides.expectedChildren !== undefined ? { expectedChildren: overrides.expectedChildren } : {}),
    hashes: [HASH_A],
    history: [],
    files: overrides.files ?? [["file.txt", fileDigest]],
  }
  await writeFile(join(base, "run.json"), JSON.stringify(runRecord))
  return { base, tree, fileDigest }
}

async function writeChildDescriptor(
  layout: Awaited<ReturnType<typeof makeLayout>>,
  phase: "running" | "stopped" | "integrated" | "cleaned",
  fileDigest: string,
) {
  const sandboxBase = join(layout.roots.sandboxes, CHILD_ID)
  const sandboxDir = join(sandboxBase, "tree")
  await mkdir(sandboxDir, { recursive: true })
  const descriptor = {
    schema_version: 1,
    provider: "atomic",
    workspace_id: CHILD_ID,
    repository_root: layout.repository,
    source_view: RUN_VIEW,
    view: CHILD_ID,
    target_view: RUN_VIEW,
    base_dir: sandboxBase,
    sandbox_dir: sandboxDir,
    relative_cwd: ".",
    owner: { host: { pid: process.pid } },
    session_id: "child-session",
    executor: "codex",
    work_item: "REPO::lead::1",
    lease_seconds: 600,
    lifecycle_ended: phase !== "running",
    lifecycle_receipt: {
      sessions: [
        {
          session_id: "child-thread",
          agent_name: "codex",
          view: CHILD_ID,
          turn_count: 1,
          status: "completed",
          change_hashes: [HASH_A],
        },
      ],
      change_hashes: [HASH_A],
      views: [CHILD_ID],
    },
    base_state: STATE_A,
    run_id: RUN_ID,
    stopped_source: {
      state: STATE_A,
      hashes: [HASH_A],
      files: [["file.txt", fileDigest]],
    },
    integrated_generation: phase === "integrated" || phase === "cleaned" ? STATE_A : undefined,
    phase,
    operation_id: randomUUID(),
  }
  await writeFile(join(layout.roots.state, `${CHILD_ID}.json`), JSON.stringify(descriptor))
}

function fakeClient(
  layout: Awaited<ReturnType<typeof makeLayout>>,
  tree: string,
  overrides: { readonly state?: string; readonly clean?: boolean; readonly scope?: "draft" | "local" } = {},
): AtomicClient {
  const viewState = overrides.state ?? STATE_A
  return {
    viewList: async () => ({
      repository_root: layout.repository,
      current_view: "dev",
      views: [
        { name: "dev", scope: "local", state: STATE_A, change_count: 1 },
        { name: RUN_VIEW, scope: overrides.scope ?? "draft", parent: "dev", state: viewState, change_count: 1 },
      ],
    }),
    log: async () => [{ hash: HASH_A, authors: [], timestamp: "2026-01-01T00:00:00Z", message: "test" }],
    status: async ({ cwd }) =>
      cwd === tree
        ? {
            repository_root: tree,
            view: RUN_VIEW,
            state: viewState,
            clean: overrides.clean ?? true,
            needs_reindex: false,
            stale_index_count: 0,
            entries: overrides.clean === false ? [{ code: "M", path: "file.txt" }] : [],
          }
        : {
            repository_root: layout.repository,
            view: "dev",
            state: STATE_A,
            clean: true,
            needs_reindex: false,
            stale_index_count: 0,
            entries: [],
          },
  } as unknown as AtomicClient
}

async function expectRefusal(promise: Promise<unknown>): Promise<AtomicError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  if (!(error instanceof AtomicError)) throw new Error(`expected AtomicError, got ${String(error)}`)
  return error
}

const ownerProbe = { pidAlive: async () => "dead" as const }

describe("requireOwnedGitDraft for omo-run-* views", () => {
  test("#given a completed omo-run view with clean verified checkout #when publishing #then it is admitted", async () => {
    // given
    const layout = await makeLayout()
    const { tree } = await writeRunFixture(layout, { completed: true })
    const client = fakeClient(layout, tree)

    // when
    const admitted = await requireOwnedGitDraft(client, {
      cwd: layout.repository,
      home: layout.home,
      view: RUN_VIEW,
      ownerProbe,
    })

    // then
    expect(admitted).toEqual({ kind: "run", view: RUN_VIEW, runId: RUN_ID, state: STATE_A })
  })

  test("#given a manual-promotion omo-run view whose children are all integrated #when publishing #then it is admitted", async () => {
    // given
    const layout = await makeLayout()
    const { tree, fileDigest } = await writeRunFixture(layout, { expectedChildren: 1 })
    await writeChildDescriptor(layout, "integrated", fileDigest)
    const client = fakeClient(layout, tree)

    // when
    const admitted = await requireOwnedGitDraft(client, {
      cwd: layout.repository,
      home: layout.home,
      view: RUN_VIEW,
      ownerProbe,
    })

    // then
    expect(admitted).toEqual({ kind: "run", view: RUN_VIEW, runId: RUN_ID, state: STATE_A })
  })

  test("#given an active omo-run view with no children and not completed #when publishing #then it is refused", async () => {
    // given
    const layout = await makeLayout()
    const { tree } = await writeRunFixture(layout)
    const client = fakeClient(layout, tree)

    // when
    const error = await expectRefusal(
      requireOwnedGitDraft(client, { cwd: layout.repository, home: layout.home, view: RUN_VIEW, ownerProbe }),
    )

    // then
    expect(error.code).toBe("ownership_mismatch")
  })

  test("#given an omo-run view with a still-running child workspace #when publishing #then it is refused", async () => {
    // given
    const layout = await makeLayout()
    const { tree, fileDigest } = await writeRunFixture(layout)
    await writeChildDescriptor(layout, "running", fileDigest)
    const client = fakeClient(layout, tree)

    // when
    const error = await expectRefusal(
      requireOwnedGitDraft(client, { cwd: layout.repository, home: layout.home, view: RUN_VIEW, ownerProbe }),
    )

    // then
    expect(error.code).toBe("ownership_mismatch")
  })

  test("#given an omo-run view with fewer integrated children than expectedChildren #when publishing #then it is refused", async () => {
    // given
    const layout = await makeLayout()
    const { tree, fileDigest } = await writeRunFixture(layout, { expectedChildren: 2 })
    await writeChildDescriptor(layout, "integrated", fileDigest)
    const client = fakeClient(layout, tree)

    // when
    const error = await expectRefusal(
      requireOwnedGitDraft(client, { cwd: layout.repository, home: layout.home, view: RUN_VIEW, ownerProbe }),
    )

    // then
    expect(error.code).toBe("ownership_mismatch")
  })

  test("#given an omo-run view that is mid-settling without completion #when publishing #then it is refused", async () => {
    // given
    const layout = await makeLayout()
    const { tree, fileDigest } = await writeRunFixture(layout, { settling: STATE_A })
    await writeChildDescriptor(layout, "integrated", fileDigest)
    const client = fakeClient(layout, tree)

    // when
    const error = await expectRefusal(
      requireOwnedGitDraft(client, { cwd: layout.repository, home: layout.home, view: RUN_VIEW, ownerProbe }),
    )

    // then
    expect(error.code).toBe("ownership_mismatch")
  })

  test("#given an unowned or drifted omo-run view #when publishing #then it is refused", async () => {
    // given
    const layout = await makeLayout()
    const { tree } = await writeRunFixture(layout, { completed: true, wrongCanonical: true })
    const client = fakeClient(layout, tree)

    // when
    const wrongOwner = await expectRefusal(
      requireOwnedGitDraft(client, { cwd: layout.repository, home: layout.home, view: RUN_VIEW, ownerProbe }),
    )
    const unregistered = await expectRefusal(
      requireOwnedGitDraft(client, {
        cwd: layout.repository,
        home: layout.home,
        view: "omo-run-missing",
        ownerProbe,
      }),
    )
    const nonWorkspace = await expectRefusal(
      requireOwnedGitDraft(client, { cwd: layout.repository, home: layout.home, view: "main", ownerProbe }),
    )

    // then
    expect(wrongOwner.code).toBe("ownership_mismatch")
    expect(unregistered.code).toBe("ownership_mismatch")
    expect(nonWorkspace.code).toBe("ownership_mismatch")
  })
})
