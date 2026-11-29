export async function openAtomicDatabase(path: string, readOnly = false) {
  if (process.versions.bun !== undefined) {
    const { Database } = await import("bun:sqlite")
    return readOnly ? new Database(path, { readonly: true }) : new Database(path)
  }
  const { DatabaseSync } = await import("node:sqlite")
  return new DatabaseSync(path, { readOnly })
}
