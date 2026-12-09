import { appendFile, mkdir, rename, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import { AtomicError } from "../../../../../atomic-core/src/index"
import { codexAtomicStateRoot, errorCode } from "./runtime-state"

const MAX_HOOK_ERROR_LOG_BYTES = 1024 * 1024
const MAX_MESSAGE_CHARS = 512

const SECRET_PATTERNS: readonly RegExp[] = [
  /(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g,
  /((?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*["']?)[^\s"',;]{4,}/gi,
]

function sanitizeHookErrorMessage(raw: string): string {
  let clean = raw.replace(/[\r\n\t]+/g, " ").replace(/[\u0000-\u001f\u007f]/g, "")
  for (const pattern of SECRET_PATTERNS) {
    clean = clean.replace(pattern, (_match, prefix?: string) =>
      typeof prefix === "string" && !/^(sk-|gh[pousr]_|xox[baprs]-)/i.test(prefix)
        ? `${prefix}[REDACTED]`
        : "[REDACTED]",
    )
  }
  return clean.trim().slice(0, MAX_MESSAGE_CHARS)
}

export function codexHookErrorLogPath(root = codexAtomicStateRoot()): string {
  return join(root, "hook-errors.log")
}

export async function logCodexHookError(
  hook: string,
  error: unknown,
  options?: { readonly root?: string; readonly maxBytes?: number; readonly now?: () => string },
): Promise<void> {
  try {
    const logPath = codexHookErrorLogPath(options?.root)
    const maxBytes = options?.maxBytes ?? MAX_HOOK_ERROR_LOG_BYTES
    await mkdir(dirname(logPath), { recursive: true, mode: 0o700 })
    const info = await stat(logPath).catch((statError: unknown) => {
      if (errorCode(statError, "ENOENT")) return undefined
      throw statError
    })
    if (info !== undefined && info.size >= maxBytes) {
      await rename(logPath, `${logPath}.1`).catch((renameError: unknown) => {
        if (errorCode(renameError, "ENOENT")) return undefined
        throw renameError
      })
    }
    const code =
      error instanceof AtomicError
        ? error.code
        : error instanceof Error && "code" in error && typeof error.code === "string"
          ? error.code
          : error instanceof Error
            ? error.name
            : "unknown_error"
    const rawMessage = error instanceof Error ? error.message : String(error)
    const entry = {
      ts: (options?.now ?? (() => new Date().toISOString()))(),
      hook: hook.slice(0, 64),
      code,
      ...(error instanceof AtomicError ? { operation: error.operation } : {}),
      ...(error instanceof AtomicError && error.recovery !== undefined ? { recovery: error.recovery } : {}),
      message: sanitizeHookErrorMessage(rawMessage),
    }
    await appendFile(logPath, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
  } catch (logError) {
    // Hook error logging must never fail or surface to Codex hook stdout/stderr.
    if (logError instanceof Error) return
  }
}
