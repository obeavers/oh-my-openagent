import { it, expect } from "bun:test"
import path from "node:path"
import { daemonEndpointPaths } from "./endpoint-paths.ts"
const platform = {
  platform: "linux" as const,
  path: path.posix,
  tmpdir: () => "/tmp",
  homedir: () => "/home/a",
  getuid: () => 1001,
  username: () => "a",
}
it("given the unix path boundary when resolving then only a shorter socket stays local", () => {
  const endpoint = (dir: string) => daemonEndpointPaths({ dir, basename: "d", pipePrefix: "omo" }, platform).socket
  expect(endpoint("/" + "a".repeat(91))).toBe("/" + "a".repeat(91) + "/d.sock")
  const long = "/" + "a".repeat(120)
  expect(
    daemonEndpointPaths({ dir: long, basename: "d", pipePrefix: "omo" }, { ...platform, tmpdir: () => long }).socket,
  ).toEqual(endpoint(long))
  expect(endpoint("/" + "a".repeat(92))).toMatch(/^\/tmp\/omo-[a-f0-9]{16}\/d.sock$/)
})
it("given distinct users when resolving the same Windows directory then pipes differ", () => {
  const input = { dir: "C:\\state", basename: "d", pipePrefix: "omo" }
  const p = { ...platform, path: path.win32, platform: "win32" as const }
  expect(daemonEndpointPaths(input, p).socket).not.toEqual(
    daemonEndpointPaths(input, { ...p, username: () => "b" }).socket,
  )
})
