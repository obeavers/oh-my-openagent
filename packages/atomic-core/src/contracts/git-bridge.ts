import * as z from "zod"

const importCount = z.strictObject({
  branch: z.string().min(1),
  commits: z.number().int().nonnegative(),
})

export const GitImportPreview = z
  .string()
  .transform((text) =>
    /^ℹ Dry run mode - no changes will be made\r?\nℹ Would import (\d+) commits? from branch '(\S+)'$/.exec(
      text.trim(),
    ),
  )
  .transform((match) => ({ branch: match?.[2], commits: Number(match?.[1]) }))
  .pipe(importCount)

export const GitImportReceipt = z
  .string()
  .transform((text) => /^✓ Imported (\d+) changes? from branch '(\S+)'$/.exec(lastLine(text)))
  .transform((match) => ({ branch: match?.[2], commits: Number(match?.[1]) }))
  .pipe(importCount)

function lastLine(text: string) {
  return text.trim().split(/\r?\n/).at(-1) ?? ""
}

export const GitShimVerification = z
  .string()
  .transform(lastLine)
  .pipe(z.literal("✓ Git HEAD matches the current Atomic view"))
  .transform(() => ({ verified: true as const }))

export const GitShimReconciliation = z
  .string()
  .transform(lastLine)
  .pipe(
    z.enum([
      "✓ Git HEAD already matches the current Atomic view",
      "✓ Reconciled Git HEAD with the current Atomic view",
    ]),
  )
  .transform((line) => ({ reconciled: line.startsWith("✓ Reconciled") }))

export const GitShimPublication = z
  .string()
  .transform((text) =>
    /^✓ Published draft view '(\S+)' on branch '(\S+)' at ([a-f0-9]+); the view remains a Draft in Atomic$/.exec(
      lastLine(text),
    ),
  )
  .transform((match) => ({ view: match?.[1], branch: match?.[2], commit: match?.[3] }))
  .pipe(
    z.strictObject({
      view: z.string().min(1),
      branch: z.string().min(1),
      commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
    }),
  )
