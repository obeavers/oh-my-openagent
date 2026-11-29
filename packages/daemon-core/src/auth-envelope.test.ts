import { it, expect } from "bun:test"
import { authenticateMessage, authEnvelope } from "./auth-envelope.ts"
it.each([
  [undefined, -32001],
  [authEnvelope("wrong", 7), -32001],
  [authEnvelope("valid", 8), -32002],
] as const)("given invalid envelope %j when authenticating then returns %i", (envelope, code) => {
  expect(authenticateMessage({ id: 8, params: { _omo: envelope } }, "valid", 7)).toMatchObject({
    id: 8,
    error: { code },
  })
})
it("given a valid envelope when authenticating then downstream sees no token", () => {
  expect(
    authenticateMessage({ id: 1, method: "read", params: { x: 4, _omo: authEnvelope("valid", 7) } }, "valid", 7),
  ).toEqual({ id: 1, method: "read", input: { id: 1, method: "read", params: { x: 4 } } })
})
