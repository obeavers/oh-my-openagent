import { expect, test } from "bun:test"
import { AtomicError } from "@oh-my-opencode/atomic-core"
import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { registerAtomicRewindCommand } from "./rewind-command"

type Handler = (args: string, ctx: unknown) => Promise<void>

function setup(rewind: (ctx: unknown) => Promise<unknown>) {
  const pi = new FakeExtensionAPI()
  registerAtomicRewindCommand(pi, rewind)
  const command = pi.commands.find((entry) => entry.name === "rewind")
  const handler = command?.options["handler"]
  if (typeof handler !== "function") throw new Error("rewind command was not registered")
  const notices: (string | undefined)[] = []
  const ctx = { ui: { notify: (_message: string, type?: string) => notices.push(type) } }
  return { ctx, notices, invoke: () => (handler as Handler)("", ctx) }
}

test.each([
  [{ kind: "undone", target: { id: "OPAAAA" } }, "info"],
  [{ kind: "refused", reason: "foreign_op_above", foreign: { id: "FOREIGN" } }, "warning"],
] as const)(
  "#given the guarded undo returns %j #when /rewind runs #then the user is notified at level %s",
  async (outcome, level) => {
    // given
    const contexts: unknown[] = []
    const { ctx, notices, invoke } = setup(async (commandCtx) => {
      contexts.push(commandCtx)
      return outcome
    })

    // when
    await invoke()

    // then
    expect(contexts).toEqual([ctx])
    expect(notices).toEqual([level])
  },
)

test("#given the undo raises a typed Atomic error #when /rewind runs #then it is reported as an error, not thrown", async () => {
  // given
  const { notices, invoke } = setup(async () => {
    throw new AtomicError("ownership_mismatch", { operation: "session binding", sideEffectsPossible: false })
  })

  // when
  await invoke()

  // then
  expect(notices).toEqual(["error"])
})
