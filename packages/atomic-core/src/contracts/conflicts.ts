import * as z from "zod"
import { AtomicError } from "../errors"

const ShortConflictLine = z.string().regex(/^[^\0\r\n]+:\d+:[a-z][a-z0-9_-]*$/)

export function parseShortConflicts(stdout: string) {
  const body = stdout.replace(/\r?\n$/, "")
  const parsed = z.array(ShortConflictLine).safeParse(body === "" ? [] : body.split(/\r?\n/))
  if (!parsed.success) {
    throw new AtomicError("invalid_response", { operation: "conflicts", sideEffectsPossible: false })
  }
  return parsed.data
}
