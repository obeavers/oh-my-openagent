import {
  type AtomicCallOptions,
  type AtomicClient,
  AtomicError,
  hasAtomicPublicationShapes,
} from "@oh-my-opencode/atomic-core"
import type { DoctorIssue } from "../framework/types"

export async function atomicPublicationDetails(
  client: Pick<AtomicClient, "queryValidatePublication">,
  call: AtomicCallOptions,
): Promise<{ readonly details: string[]; readonly issue?: DoctorIssue }> {
  if (!(await hasAtomicPublicationShapes(call.cwd))) return { details: ["SHACL shapes: absent (.atomic/shapes/)"] }

  const details = ["SHACL shapes: present (.atomic/shapes/)"]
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
    details.push(`SHACL publication validation: unavailable (${error.code})`)
    return { details, issue: { title: error.code, description: error.recovery, severity: "warning" } }
  }
}
