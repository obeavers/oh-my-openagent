import { expect, test } from "bun:test"
import { openCodeRecordingOwner } from "./recorder-inventory"

const cases = [
  { registered: [], installed: [], files: [], owner: "omo" },
  { registered: ["file:///fixture/atomic-opencode-adapter/dist/index.js"], installed: [], files: [], owner: "omo" },
  { registered: undefined, installed: [], files: [], owner: "unavailable" },
  { registered: [], installed: ["opencode"], files: [], owner: "unavailable" },
  {
    registered: ["file:///fixture/.config/opencode/plugins/atomic-hooks.ts"],
    installed: ["opencode"],
    files: ["/fixture/.config/opencode/plugins/atomic-hooks.ts"],
    owner: "external",
  },
  {
    registered: ["C:\\fixture\\atomic-opencode-adapter\\dist\\index.js"],
    installed: [],
    files: [],
    owner: "omo",
  },
  {
    registered: ["C:\\fixture\\.config\\opencode\\plugins\\atomic-hooks.ts"],
    installed: ["opencode"],
    files: ["C:\\fixture\\.config\\opencode\\plugins\\atomic-hooks.ts"],
    owner: "external",
  },
  { registered: ["unknown-atomic-opencode"], installed: ["opencode"], files: [], owner: "unavailable" },
] as const

test.each(cases)(
  "#given an effective OpenCode plugin inventory #when auto resolves recording #then owner is $owner",
  (row: (typeof cases)[number]) => {
    const { registered, installed, files, owner } = row

    const resolved = openCodeRecordingOwner({ preference: "auto", registered, installed, installedFiles: files })

    expect(resolved).toBe(owner)
  },
)
