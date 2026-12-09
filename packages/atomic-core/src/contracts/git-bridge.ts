import * as z from "zod"

const importCount = z.strictObject({
  branch: z.string().min(1),
  commits: z.number().int().nonnegative(),
})

const ANSI_ESCAPE = /\u001b\[[0-9;]*[a-zA-Z]/g

function normalizedLines(text: string): readonly string[] {
  return text
    .replace(ANSI_ESCAPE, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

function lastLine(text: string) {
  return normalizedLines(text).at(-1) ?? ""
}

export const GitImportPreview = z
  .string()
  .transform((text) =>
    /^ℹ Dry run mode - no changes will be made\r?\nℹ Would import (\d+) commits? from branch '(\S+)'$/.exec(
      text.replace(ANSI_ESCAPE, "").trim(),
    ),
  )
  .transform((match) => ({ branch: match?.[2], commits: Number(match?.[1]) }))
  .pipe(importCount)

export const GitImportReceipt = z
  .string()
  .transform((text) => /^✓ Imported (\d+) changes? from branch '(\S+)'$/.exec(lastLine(text)))
  .transform((match) => ({ branch: match?.[2], commits: Number(match?.[1]) }))
  .pipe(importCount)

const VERIFY_CONFIRMED = /^✓\s+Git HEAD (?:already )?matches the current Atomic view(?:\b.*)?$/
const VERIFY_FAILURE = /^✗\s+/
const RECONCILE_ALREADY = /^✓\s+Git HEAD already matches the current Atomic view(?:\b.*)?$/
const RECONCILE_APPLIED = /^✓\s+Reconciled Git HEAD with the current Atomic view(?:\b.*)?$/

const GitShimVerificationJson = z
  .object({
    verified: z.literal(true).optional(),
    matched: z.literal(true).optional(),
  })
  .refine((value) => value.verified === true || value.matched === true)

export const GitShimVerification = z
  .string()
  .transform((text): { verified: true } | null => {
    const trimmed = text.replace(ANSI_ESCAPE, "").trim()
    if (trimmed.startsWith("{")) {
      try {
        const parsed = GitShimVerificationJson.safeParse(JSON.parse(trimmed))
        return parsed.success ? { verified: true as const } : null
      } catch {
        return null
      }
    }
    const lines = normalizedLines(trimmed)
    if (lines.length === 0 || lines.some((line) => VERIFY_FAILURE.test(line))) return null
    return lines.some((line) => VERIFY_CONFIRMED.test(line)) ? { verified: true as const } : null
  })
  .pipe(z.strictObject({ verified: z.literal(true) }))

const GitShimReconciliationJson = z.object({ reconciled: z.boolean() })

export const GitShimReconciliation = z
  .string()
  .transform((text): { reconciled: boolean } | null => {
    const trimmed = text.replace(ANSI_ESCAPE, "").trim()
    if (trimmed.startsWith("{")) {
      try {
        const parsed = GitShimReconciliationJson.safeParse(JSON.parse(trimmed))
        return parsed.success ? { reconciled: parsed.data.reconciled } : null
      } catch {
        return null
      }
    }
    const lines = normalizedLines(trimmed)
    if (lines.length === 0 || lines.some((line) => VERIFY_FAILURE.test(line))) return null
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index] ?? ""
      if (RECONCILE_APPLIED.test(line)) return { reconciled: true }
      if (RECONCILE_ALREADY.test(line)) return { reconciled: false }
    }
    return null
  })
  .pipe(z.strictObject({ reconciled: z.boolean() }))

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
