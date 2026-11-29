import { atomicRecordingJournalPath, inspectAtomicRecordingJournal } from "@oh-my-opencode/atomic-core"

function quote(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`
}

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
    for (const { id, session } of inFlight) {
      details.push(
        `Before discarding, check: cd ${quote(session.cwd)} && atomic session show --json ${quote(session.sessionId)}`,
      )
      details.push(`cd ${quote(repository)} && omo-agent-toolkit doctor --discard-atomic-recording ${agent}:${id}`)
    }
  }
  return { details, unresolved }
}
