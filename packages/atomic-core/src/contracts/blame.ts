import { AtomicError } from "../errors"

const blameRow = /^([A-Z2-7]{52}) \(([^\x00-\x1f]+?) +(\d{4}-\d{2}-\d{2}) +([1-9]\d*)\) (.*)$/u

export type AtomicBlameLine = {
  readonly hash: string
  readonly author: string
  readonly date: string
  readonly reportedLine: number
  readonly line: number
  readonly text: string
}

/** Atomic 0.22.1 prints chunk-relative numbers; file positions follow output order. */
export function parseAtomicBlame(stdout: string): AtomicBlameLine[] {
  if (stdout === "") return []
  const rows = stdout.replace(/\r?\n$/, "").split(/\r?\n/)
  return rows.map((row, index) => {
    const [, hash, author, date, number, text] = blameRow.exec(row) ?? []
    const reportedLine = Number(number)
    if (
      hash === undefined ||
      author === undefined ||
      date === undefined ||
      text === undefined ||
      !Number.isSafeInteger(reportedLine)
    ) {
      throw new AtomicError("invalid_response", {
        operation: "blame",
        sideEffectsPossible: false,
        diagnostic: `Unsupported blame row at output line ${index + 1}`,
      })
    }
    return { hash, author, date, reportedLine, line: index + 1, text }
  })
}
