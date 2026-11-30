import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import { closeSync, fchmodSync, linkSync, openSync, readFileSync, renameSync, writeSync } from "node:fs"
import { dirname } from "node:path"
import { isPlainRecord } from "@oh-my-opencode/mcp-stdio-core/record"
import type { DaemonEndpointPaths } from "./endpoint-paths.ts"
import { unlinkQuietly } from "./file-lock.ts"
import { ensurePrivateDirectory, writePrivateFile } from "./private-files.ts"
export const AUTH_ERROR_CODE = -32001
export const PROTOCOL_ERROR_CODE = -32002

export type DaemonAuthEnvelope = {
  readonly protocolVersion: number
  readonly token: string
}

export type JsonRpcErrorResponse = {
  readonly jsonrpc: "2.0"
  readonly id: string | number | null
  readonly error: {
    readonly code: number
    readonly message: string
    readonly data: { readonly code: string }
  }
}

export type AuthenticatedMessage = {
  readonly input: Record<string, unknown>
  readonly id: string | number | null
  readonly method: string | undefined
}

const AUTH_TOKEN_BYTES = 32

export function authEnvelope(token: string, protocolVersion: number): DaemonAuthEnvelope {
  return { protocolVersion, token }
}

export function readAuthToken(paths: DaemonEndpointPaths): string | null {
  try {
    const token = readFileSync(paths.auth, "utf8").trim()
    return token.length > 0 ? token : null
  } catch (error) {
    if (error instanceof Error) return null
    throw error
  }
}

export function readOrCreateAuthToken(paths: DaemonEndpointPaths): string {
  const existing = readAuthToken(paths)
  if (existing) return existing
  return createAuthToken(paths)
}

export function rotateAuthToken(paths: DaemonEndpointPaths): string {
  ensurePrivateDirectory(dirname(paths.auth))
  const token = randomBytes(AUTH_TOKEN_BYTES).toString("base64url")
  writePrivateFile(paths.auth, `${token}\n`)
  return token
}

export function authenticateMessage(
  raw: unknown,
  expectedToken: string,
  expectedVersion: number,
): AuthenticatedMessage | JsonRpcErrorResponse {
  const id = jsonRpcId(raw)
  if (!isPlainRecord(raw)) return authError(id)
  const params = raw["params"]
  if (!isPlainRecord(params)) return authError(id)
  const envelope = params["_omo"]
  if (!isPlainRecord(envelope)) return authError(id)
  const protocolVersion = envelope["protocolVersion"]
  if (protocolVersion !== expectedVersion) return protocolError(id)
  const token = envelope["token"]
  if (typeof token !== "string" || !tokenMatches(token, expectedToken)) return authError(id)
  const cleanParams: Record<string, unknown> = { ...params }
  delete cleanParams["_omo"]
  return {
    input: { ...raw, params: cleanParams },
    id,
    method: typeof raw["method"] === "string" ? raw["method"] : undefined,
  }
}

export function isAuthErrorResponse(message: unknown): boolean {
  if (!isPlainRecord(message)) return false
  const error = message["error"]
  if (!isPlainRecord(error)) return false
  const data = error["data"]
  return error["code"] === AUTH_ERROR_CODE && isPlainRecord(data) && data["code"] === "daemon_authentication_failed"
}

function createAuthToken(paths: DaemonEndpointPaths): string {
  ensurePrivateDirectory(dirname(paths.auth))
  const token = randomBytes(AUTH_TOKEN_BYTES).toString("base64url")
  const temp = `${paths.auth}.${process.pid}.${randomUUID()}.tmp`
  const fd = openSync(temp, "wx", 0o600)
  try {
    try {
      writeSync(fd, `${token}\n`)
      if (process.platform !== "win32") fchmodSync(fd, 0o600)
    } finally {
      closeSync(fd)
    }
    try {
      linkSync(temp, paths.auth)
      return token
    } catch (error) {
      if (errorCode(error) === "EEXIST") {
        const existing = readAuthToken(paths)
        if (existing) return existing
        renameSync(temp, paths.auth)
        return token
      }
      throw error
    }
  } finally {
    unlinkQuietly(temp)
  }
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined
  const code = Reflect.get(error, "code")
  return typeof code === "string" ? code : undefined
}

function tokenMatches(candidate: string, expected: string): boolean {
  const candidateBytes = Buffer.from(candidate)
  const expectedBytes = Buffer.from(expected)
  return candidateBytes.length === expectedBytes.length && timingSafeEqual(candidateBytes, expectedBytes)
}

function jsonRpcId(raw: unknown): string | number | null {
  if (!isPlainRecord(raw)) return null
  const id = raw["id"]
  return typeof id === "string" || typeof id === "number" || id === null ? id : null
}

function authError(id: string | number | null): JsonRpcErrorResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code: AUTH_ERROR_CODE,
      message: "daemon authentication failed",
      data: { code: "daemon_authentication_failed" },
    },
  }
}

function protocolError(id: string | number | null): JsonRpcErrorResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code: PROTOCOL_ERROR_CODE,
      message: "daemon protocol mismatch",
      data: { code: "daemon_protocol_mismatch" },
    },
  }
}
