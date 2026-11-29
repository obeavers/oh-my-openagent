import { createRequire } from "node:module"

// OpenCode embeds Bun's SQLite module, not the newer node:sqlite compatibility module.
type SQLitePort = Pick<import("node:sqlite").DatabaseSync, "exec" | "close">
type SQLiteConstructor = new (path: string) => SQLitePort

export const DatabaseSync: SQLiteConstructor = process.versions.bun === undefined
  ? createRequire(import.meta.url)("node:sqlite").DatabaseSync
  : createRequire(import.meta.url)("bun:sqlite").Database
