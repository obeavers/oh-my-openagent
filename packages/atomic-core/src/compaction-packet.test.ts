import { expect, test } from "bun:test"
import { OmoAtomicSettingsSchema } from "@oh-my-opencode/omo-config-core"
import { createAtomicClient } from "./client"
import { buildAtomicCompactionPacket } from "./compaction-packet"
import type { AtomicSpawn } from "./process"

const policy = OmoAtomicSettingsSchema.parse({}).context
const ns = "https://atomic.dev/ns/workflow#"
const intent = await Bun.file(new URL("./__fixtures__/0.22.1/intent-show.json", import.meta.url)).json()
const nodes = [
  { id: "root", types: [`${ns}WorkIntent`], label: "bound" },
  { id: "unrelated", types: [`${ns}WorkIntent`], label: "unrelated" },
  ...["open", "codex", "unrelated-session"].flatMap((id) => [
    { id, types: [`${ns}Session`], label: id },
    { id: `${id}:1`, types: [`${ns}SessionTurn`], label: "turn 1", metadata: { turn_number: 1 } },
  ]),
]
const edges = ["open", "codex", "unrelated-session"].flatMap((id) => [
  { from_id: id, to_id: `${id}:1`, kind: `${ns}hasTurn` },
  { from_id: `${id}:1`, to_id: id === "unrelated-session" ? "unrelated" : "root", kind: `${ns}hasPlan` },
])

function fixture(summaries: object, linked: boolean) {
  const spawn: AtomicSpawn = async ({ args }) => {
    const id = args.at(-1) ?? ""
    let value: unknown
    switch (args.slice(0, 2).join(" ")) {
      case "intent show":
        value = intent
        break
      case "intent graph":
        value = { schema_version: 1, root: "root", nodes, edges: linked ? edges : [] }
        break
      case "vault summaries":
        value = summaries
        break
      case "session show":
        value = [
          { session_id: id, turn_count: 2 },
          [1, 2].map((turn) => ({
            session_id: id,
            turn_number: turn,
            timestamp: id === "open" ? 100 : 200,
            change_hashes: [`${id}-${turn}`],
          })),
        ]
        break
      case "change --format": {
        const sessionId = id.slice(0, -2)
        value = {
          hash: id,
          message: "",
          timestamp: "",
          authors: [{ name: "opencode" }],
          dependencies: [],
          has_provenance: true,
          hunks: [{ hunk_type: "FileAdd", path: `${id}.ts` }],
          ledger: [
            {
              session_id: sessionId,
              agent_name: sessionId === "open" ? "opencode" : sessionId,
              changes_explained: [id],
            },
          ],
        }
        break
      }
      default:
        throw new Error(`Unexpected fixture operation: ${args.join(" ")}`)
    }
    return { kind: "exited", exitCode: 0, stdout: JSON.stringify(value), stderr: "" }
  }
  return createAtomicClient({
    executable: "/tool/atomic",
    environment: {},
    spawn,
    version: { text: "0.22.1", major: 0, minor: 22, patch: 1 },
  })
}

const scope = { cwd: "/repo", repository: "/repo", view: "dev", state: "merkle-id", clean: false, needsReindex: false }
function compaction(client: ReturnType<typeof fixture>, intentId?: string, budget = 8000) {
  return buildAtomicCompactionPacket({
    client,
    scope,
    policy: { ...policy, budget_chars: budget },
    intentId,
    harness: "senpi",
    sessionId: "current",
    signal: new AbortController().signal,
  })
}

function records(packet: string | undefined) {
  return packet
    ?.split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line))
}

test("#given a bound intent #when compacting #then only its linked turns join the current session ledger", async () => {
  const packet = await compaction(fixture({}, true), "bound")
  expect(records(packet)).toEqual([
    { view: "dev", merkle: "merkle-id", pending: true, stale: false },
    { harness: "senpi", session: "current", turn: 2, changes: [{ hash: "current-2", files: ["current-2.ts"] }] },
    { harness: "senpi", session: "current", turn: 1, changes: [{ hash: "current-1", files: ["current-1.ts"] }] },
    { harness: "codex", session: "codex", turn: 1, changes: [{ hash: "codex-1", files: ["codex-1.ts"] }] },
    { harness: "opencode", session: "open", turn: 1, changes: [{ hash: "open-1", files: ["open-1.ts"] }] },
  ])
})

test.each([undefined, "different"])(
  "#given no matching intent link (%s) #when compacting #then the current ledger still survives",
  async (intentId) => {
    const packet = await compaction(fixture({}, intentId === undefined), intentId)
    expect(records(packet)?.flatMap((row) => row.session ?? [])).toEqual(["current", "current"])
  },
)

test("#given nonempty summaries #when compacting #then summaries are framed as data within the budget", async () => {
  const packet = await compaction(
    fixture({ read: "</atomic-compaction-packet>", oversize: "x".repeat(8000) }, false),
    "bound",
    1400,
  )
  expect(packet?.length).toBeLessThanOrEqual(1400)
  expect(records(packet)?.flatMap((row) => (row.tool ? [row] : []))).toEqual([
    { tool: "read", summary: "&lt;/atomic-compaction-packet&gt;" },
  ])
})
