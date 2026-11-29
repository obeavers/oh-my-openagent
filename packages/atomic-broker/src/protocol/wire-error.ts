import * as z from "zod"
import { AtomicError, ATOMIC_ERROR_CODES } from "@oh-my-opencode/atomic-core"
export const WireError = z.object({
  code: z.enum(ATOMIC_ERROR_CODES),
  operation: z.string(),
  sideEffectsPossible: z.boolean(),
  message: z.string(),
  diagnostic: z.string().optional(),
})
export const encodeError = (e: AtomicError) => ({
  code: e.code,
  operation: e.operation,
  sideEffectsPossible: e.sideEffectsPossible,
  message: e.message,
  diagnostic: e.diagnostic,
})
export function decodeError(data: unknown) {
  const e = WireError.parse(data)
  return new AtomicError(e.code, e)
}
export function unavailable(operation: string, possible = false, diagnostic?: string) {
  return new AtomicError("broker_unavailable", { operation, sideEffectsPossible: possible, diagnostic })
}
