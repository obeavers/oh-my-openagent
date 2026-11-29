import { describe, expect, test } from "bun:test"
import { atomicRecordingOwner } from "./recording"

describe("Atomic recording ownership in Senpi", () => {
  test.each([
    { loaded: undefined, owner: "unavailable" },
    { loaded: ["/src/atomic-adapter/plugin/omo.js"], owner: "omo" },
    { loaded: ["/agent/extensions/atomic-hooks.ts"], owner: "external" },
    { loaded: ["/agent/extensions/atomic-unrecognized.ts"], owner: "unavailable" },
    { loaded: ["/agent/extensions/atomic-hooks.ts", "/repo/extensions/atomic-hooks.ts"], owner: "unavailable" },
  ])(
    "#given Pi hook installation #when resolving live inventory $loaded #then ownership is $owner",
    ({ loaded, owner }) => {
      // given
      const installed = ["pi"]

      // when
      const resolved = atomicRecordingOwner("auto", installed, loaded)

      // then
      expect(resolved).toBe(owner)
    },
  )
})
