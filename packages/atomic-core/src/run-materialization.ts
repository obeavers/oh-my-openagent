import { AtomicError } from "./errors"
export class RunMergeConflict extends AtomicError {
  constructor(
    readonly kind: "conflict" | "materialization",
    readonly file: string,
    readonly checkout?: string,
    detail?: string,
  ) {
    super("promotion_conflict", {
      operation: "run integration",
      message: detail ?? `Cannot verify materialization of ${file}.`,
      sideEffectsPossible: false,
    })
  }
}
