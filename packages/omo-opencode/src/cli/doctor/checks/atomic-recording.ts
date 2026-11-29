import { atomicRecordingJournalPath, inspectAtomicRecordingJournal } from "@oh-my-opencode/atomic-core"

export async function atomicRecordingDetails(repository: string) {
  const details: string[] = []
  let unresolved = 0
  for (const agent of ["opencode", "pi"] as const) {
    const path = atomicRecordingJournalPath(agent)
    const entries = await inspectAtomicRecordingJournal(path, repository)
    const inFlight = entries.filter((entry) => entry.state === "in_flight")
    unresolved += entries.length
    details.push(
      `Atomic ${agent} journal for ${repository}: queued=${entries.length - inFlight.length}, in_flight=${inFlight.length}; ${path}`,
    )
    for (const { id } of inFlight) {
      details.push(
        `To discard this in-flight entry, ask an agent in ${repository} to call atomic_workspace with {"operation":"discard_recording","recording_key":"${agent}:${id}"}. The tool verifies the Atomic session before discarding.`,
      )
    }
  }
  return { details, unresolved }
}
