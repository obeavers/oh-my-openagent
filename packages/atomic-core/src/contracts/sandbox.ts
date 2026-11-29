import * as z from "zod"
import { AtomicError } from "../errors"

const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/)
const viewName = z.string().min(1)
const entryCount = z.number().int().nonnegative()

const AtomicSandboxPointerSchema = z.looseObject({
  repository: z.looseObject({
    authority: z.string().min(1),
    repository_id: z.string().min(1),
  }),
  view: viewName,
  view_id: z.string().min(1),
  token: z.string().min(1),
})

export type AtomicSandboxPointer = z.infer<typeof AtomicSandboxPointerSchema>

const materialized = z.object({ entries: entryCount, view: viewName, directory: z.string().min(1) })
const staged = z.object({
  view: viewName,
  base: viewName,
  directory: z.string().min(1),
  manifest: digest,
  base_layer: digest,
  delta_files: entryCount,
})

function parse<T>(schema: z.ZodType<T>, value: unknown, operation: string): T {
  const result = schema.safeParse(value)
  if (!result.success) {
    // Do not attach stdout or parser diagnostics: a pointer contains a bearer token.
    throw new AtomicError("invalid_response", {
      operation,
      sideEffectsPossible: true,
      message: `atomic ${operation} output does not match the pinned contract`,
    })
  }
  return result.data
}

export function parseSandboxPointer(stdout: string): AtomicSandboxPointer {
  let value: unknown
  try {
    value = JSON.parse(stdout)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    value = undefined
  }
  return parse(AtomicSandboxPointerSchema, value, "sandbox open")
}

export function parseSandboxMaterialized(stdout: string) {
  const match = /^Materialized (\d+) entries of view '(.+)' into (.+)$/.exec(stdout.trimEnd())
  return parse(
    materialized,
    {
      entries: Number(match?.[1]),
      view: match?.[2],
      directory: match?.[3],
    },
    "sandbox materialize",
  )
}

export function parseSandboxStaged(stdout: string) {
  const match =
    /^Staged '(.+)' \(delta over '(.+)'\)\r?\n +Image: +(.+)\r?\n +Manifest: +(\S+)\r?\n +Base layer: +(\S+)\r?\n +Delta files: +(\d+)$/.exec(
      stdout.trimEnd(),
    )
  return parse(
    staged,
    {
      view: match?.[1],
      base: match?.[2],
      directory: match?.[3],
      manifest: match?.[4],
      base_layer: match?.[5],
      delta_files: Number(match?.[6]),
    },
    "sandbox stage",
  )
}
