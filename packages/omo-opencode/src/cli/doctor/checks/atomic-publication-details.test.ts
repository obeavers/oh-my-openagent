import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AtomicError, type AtomicClient } from "@oh-my-opencode/atomic-core"
import { atomicPublicationDetails } from "./atomic-publication-details"

test.each([false, true])("validates built-in SHACL shapes regardless of custom shapes (%s)", async (customShapes) => {
  // given
  const cwd = await mkdtemp(join(tmpdir(), "atomic-doctor-publication-"))
  try {
    if (customShapes) {
      await mkdir(join(cwd, ".atomic", "shapes"), { recursive: true })
      await writeFile(join(cwd, ".atomic", "shapes", "local.ttl"), "@prefix sh: <http://www.w3.org/ns/shacl#> .\n")
    }
    let validated = false
    const client: Pick<AtomicClient, "queryValidatePublication"> = {
      async queryValidatePublication() {
        validated = true
        return {
          engine: "PurRDF",
          engine_version: "3.0.1",
          profile: "publication",
          profile_identity: "profile",
          snapshot_identity: "snapshot-id",
          conforms: true,
          scope: "snapshot",
          target_coverage: [],
          diagnostics: [],
          results: [],
          report_ntriples: "",
        }
      },
    }

    // when
    const result = await atomicPublicationDetails(client, { cwd })

    // then
    expect(validated).toBe(true)
    expect(result.details).toEqual([
      customShapes ? "SHACL shapes: built-in + custom (.atomic/shapes/)" : "SHACL shapes: built-in only",
      "SHACL publication validation: conforms (0 result(s), snapshot snapshot-id)",
    ])
    expect(result.issue).toBeUndefined()
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test("#given an Atomic binary without SHACL publication validation #when doctor checks publication details #then it reports unsupported without warning", async () => {
  // given
  const cwd = await mkdtemp(join(tmpdir(), "atomic-doctor-publication-unsupported-"))
  try {
    const client: Pick<AtomicClient, "queryValidatePublication"> = {
      async queryValidatePublication() {
        throw new AtomicError("unsupported_capability", {
          operation: "query validate",
          sideEffectsPossible: false,
        })
      },
    }

    // when
    const result = await atomicPublicationDetails(client, { cwd })

    // then
    expect(result.details).toEqual([
      "SHACL shapes: built-in only",
      "SHACL publication validation: unsupported by installed Atomic version",
    ])
    expect(result.issue).toBeUndefined()
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})
