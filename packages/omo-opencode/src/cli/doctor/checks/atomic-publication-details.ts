import {
  type AtomicCallOptions,
  type AtomicClient,
  AtomicError,
  hasCustomAtomicShapes,
} from "@oh-my-opencode/atomic-core"
import type { DoctorIssue } from "../framework/types"

export async function atomicPublicationDetails(
  client: Pick<AtomicClient, "queryValidatePublication">,
  call: AtomicCallOptions,
): Promise<{ readonly details: string[]; readonly issue?: DoctorIssue }> {
  const customShapes = await hasCustomAtomicShapes(call.cwd)
  const details = [customShapes ? "SHACL shapes: built-in + custom (.atomic/shapes/)" : "SHACL shapes: built-in only"]
  try {
    const report = await client.queryValidatePublication(call)
    const verdict = report.conforms ? "conforms" : "does not conform"
    const summary = `${verdict} (${report.results.length} result(s), snapshot ${report.snapshot_identity})`
    details.push(`SHACL publication validation: ${summary}`)
    return {
      details,
      issue: report.conforms
        ? undefined
        : {
            title: "publication_blocked",
            description: `Atomic publication validation ${summary}.`,
            severity: "warning",
          },
    }
  } catch (error) {
    if (!(error instanceof AtomicError)) throw error
    if (error.code === "unsupported_capability") {
      details.push("SHACL publication validation: unsupported by installed Atomic version")
      return { details }
    }
    details.push(`SHACL publication validation: unavailable (${error.code})`)
    return { details, issue: { title: error.code, description: error.recovery, severity: "warning" } }
  }
}
