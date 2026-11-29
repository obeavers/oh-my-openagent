import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AtomicClient } from "@oh-my-opencode/atomic-core"
import { atomicPublicationDetails } from "./atomic-publication-details"

test.each([false, true])("reports publication validation only when shapes exist (%s)", async (shapes) => {
  // given
  const cwd = await mkdtemp(join(tmpdir(), "atomic-doctor-publication-"))
  try {
    if (shapes) await mkdir(join(cwd, ".atomic", "shapes"), { recursive: true })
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
    expect(validated).toBe(shapes)
    expect(result.details).toEqual(
      shapes
        ? [
            "SHACL shapes: present (.atomic/shapes/)",
            "SHACL publication validation: conforms (0 result(s), snapshot snapshot-id)",
          ]
        : ["SHACL shapes: absent (.atomic/shapes/)"],
    )
    expect(result.issue).toBeUndefined()
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})
