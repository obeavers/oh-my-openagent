import { expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createReplaySpawn, exited, readFixture } from "./__fixtures__/replay-spawn"
import { createAtomicClient } from "./client"
import { createEvidenceManifest, renderEvidenceProof, verifyEvidenceManifest } from "./evidence"

const evidenceDir = ".omo/evidence/run"
const report = `${evidenceDir}/qa.txt`
const sha256 = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
const initial = "NJUUNRT4QXI46XI2R6DFEZX3U2JZBEPSUQO4AMRIFWKK27LTM5CQ"
const firstChange = "YY7TTP2NVOHSJV3H6STXX3ACP3QM65FVSAGJLPIHSM7CAJFVOPRA"

async function fixture() {
  const repository = await realpath(await mkdtemp(join(tmpdir(), "atomic-evidence-")))
  await mkdir(join(repository, evidenceDir), { recursive: true })
  await writeFile(join(repository, report), "abc")
  const status = {
    schema_version: 1,
    repository_root: repository,
    view: "dev",
    state: initial,
    clean: true,
    needs_reindex: false,
    stale_index_count: 0,
    entries: [] as { path: string; status: string; code: string; details: null }[],
  }
  const { spawn } = createReplaySpawn(({ args }) => {
    if (args[0] === "status") return exited(JSON.stringify(status))
    if (args[0] === "log") {
      return exited(JSON.stringify(JSON.parse(readFixture("log-json.txt")).slice(0, 1)))
    }
    return exited("", 1, "unexpected read")
  })
  const client = createAtomicClient({
    executable: "atomic",
    environment: {},
    spawn,
    version: { major: 0, minor: 22, patch: 1, text: "0.22.1" },
  })
  const call = { cwd: repository, repository, evidenceDir }
  return {
    repository,
    status,
    capture: () => createEvidenceManifest(client, { ...call, limit: 1 }),
    verify: (manifest: Awaited<ReturnType<typeof createEvidenceManifest>>) =>
      verifyEvidenceManifest(client, { ...call, manifest }),
    async [Symbol.asyncDispose]() {
      await rm(repository, { recursive: true, force: true })
    },
  }
}

test("round-trips a manifest with the recorded Merkle, change and artifact checksum", async () => {
  // given
  await using setup = await fixture()

  // when
  const manifest = await setup.capture()

  // then
  expect(manifest).toEqual({
    view: "dev",
    view_state: initial,
    change_hashes: [firstChange],
    files: [{ path: report, sha256 }],
  })
  await expect(setup.verify(manifest)).resolves.toEqual({ verified: true })
})

test.each(["modified", "removed", "added"])("names the %s artifact when evidence drifts", async (change) => {
  // given
  await using setup = await fixture()
  const manifest = await setup.capture()
  const path = change === "added" ? `${evidenceDir}/added.txt` : report
  if (change === "removed") await rm(join(setup.repository, path))
  else await writeFile(join(setup.repository, path), "replacement")

  // when / then
  await expect(setup.verify(manifest)).rejects.toMatchObject({
    code: "evidence_artifact_drift",
    message: expect.stringContaining(path),
    sideEffectsPossible: false,
  })
})

test.each(["recorded", "unrecorded"])("rejects a %s tracked change after capture", async (change) => {
  // given
  await using setup = await fixture()
  const manifest = await setup.capture()
  if (change === "recorded") setup.status.state = "MZLVVCRAGSFV72646SCOZR7EKRELJ6TPSW7PBKWZ3JWPGQONNW2Q"
  else setup.status.entries.push({ path: "tracked.ts", status: "modified", code: "M", details: null })

  // when / then
  await expect(setup.verify(manifest)).rejects.toMatchObject({
    code: "evidence_view_drift",
    sideEffectsPossible: false,
  })
})

test("does not hash a symlink in a QA directory", async () => {
  // given
  await using setup = await fixture()
  const path = `${evidenceDir}/linked.txt`
  await symlink("qa.txt", join(setup.repository, path), "file")

  // when / then
  await expect(setup.capture()).rejects.toMatchObject({
    code: "evidence_artifact_drift",
    message: expect.stringContaining(path),
  })
})

test("renders one checksum line per file without publishing artifact contents", async () => {
  // given
  await using setup = await fixture()
  const privateText = "this evidence must never appear in a PR"
  await writeFile(join(setup.repository, evidenceDir, "second.txt"), privateText)
  const manifest = await setup.capture()

  // when
  const markdown = renderEvidenceProof(manifest)

  // then
  const lines = markdown.match(/^ {4}[a-f0-9]{64} {2}\S+$/gm)
  expect(lines).toEqual(manifest.files.map((file) => `    ${file.sha256}  ${file.path}`))
  expect(markdown).toContain(initial)
  expect(markdown).toContain(firstChange)
  expect(markdown).not.toContain(privateText)
})
