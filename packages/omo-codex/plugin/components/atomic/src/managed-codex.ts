import { spawn } from "node:child_process"
import { realpath } from "node:fs/promises"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"
import * as z from "zod"
import { AtomicError } from "../../../../../atomic-core/src/index"

const threadStart = z.object({ cwd: z.string(), thread: z.object({ id: z.uuid() }) })
const hook = z.object({
  eventName: z.string(),
  source: z.string(),
  handlerType: z.string(),
  command: z.string().optional(),
  sourcePath: z.string(),
  pluginId: z.string().nullish(),
  enabled: z.boolean(),
  trustStatus: z.string(),
  matcher: z.string().nullish(),
})
const inventory = z.object({
  data: z.array(z.object({ cwd: z.string(), errors: z.array(z.unknown()), hooks: z.array(hook) })).length(1),
})
const verbs = new Map([
  ["sessionStart", "session-start"],
  ["userPromptSubmit", "user-prompt-submit"],
  ["preToolUse", "pre-tool-use"],
  ["postToolUse", "post-tool-use"],
  ["postCompact", "post-compact"],
  ["stop", "stop"],
  ["sessionEnd", "session-end"],
])
const wire = z.looseObject({
  id: z.number().optional(),
  method: z.string().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
  params: z.unknown().optional(),
})
const rpcError = z.object({ code: z.number(), message: z.string() })
type Reply = { readonly result: unknown; readonly error: unknown }
const completion = z.object({ threadId: z.uuid(), turn: z.object({ id: z.uuid(), status: z.literal("completed") }) })
const hookEvent = z.object({
  threadId: z.uuid(),
  turnId: z.string().nullish(),
  run: z.object({ eventName: z.string(), sourcePath: z.string(), status: z.string() }),
})

export function capability(message: string) {
  return new AtomicError("unsupported_capability", {
    operation: "Codex managed member",
    sideEffectsPossible: false,
    message,
  })
}

export function checkRecorder(value: unknown, cwd: string, bundle: string, requireOwn: boolean) {
  const parsed = inventory.safeParse(value)
  const entry = parsed.success ? parsed.data.data[0] : undefined
  if (!entry || entry.cwd !== cwd || entry.errors.length > 0)
    throw capability("Effective Codex hook inventory is unavailable.")
  const own = new Set<string>()
  for (const item of entry.hooks) {
    const verb = verbs.get(item.eventName)
    const expected = `node "${bundle}" hook ${verb}`
    const bundled =
      verb &&
      item.handlerType === "command" &&
      item.source === "plugin" &&
      (item.command === expected ||
        item.command === `node "\${PLUGIN_ROOT}/components/atomic/dist/cli.js" hook ${verb}`) &&
      item.sourcePath.startsWith(`${bundle.split("/components/atomic/dist/cli.js")[0]}/hooks/`) &&
      item.pluginId === "omo@sisyphuslabs"
    if (bundled && item.enabled && ["managed", "trusted"].includes(item.trustStatus) && !item.matcher) {
      if (own.has(item.eventName)) throw capability("Multiple OmO Atomic hooks are active.")
      own.add(item.eventName)
    } else if (
      !bundled &&
      [item.command, item.pluginId, item.sourcePath.split(/[\\/]/).at(-1)].some(
        (value) => value && /(?:^|[\s/"'\\])atomic(?:$|[\s/"'\\])|atomic(?:-codex|dotdev)/i.test(value),
      )
    ) {
      throw capability("An external Atomic recorder is visible; Codex Atomic isolation is unavailable.")
    }
  }
  if (
    requireOwn &&
    [...verbs.keys()].some((event) => event !== "sessionEnd" && event !== "postCompact" && !own.has(event))
  ) {
    throw capability("The required OmO Atomic hooks are not all active and trusted.")
  }
}

export function startManagedCodex({ cwd, nonce, bundle }: { cwd: string; nonce: string; bundle: string }) {
  const child = spawn("codex", ["app-server"], {
    cwd,
    env: {
      ...process.env,
      SHELL: process.env["SHELL"] || "/bin/sh",
      OMO_ATOMIC_MEMBER_LAUNCH: nonce,
      // Keep the inspected local hook bundle pinned for the life of the managed turn.
      OMO_CODEX_AUTO_UPDATE_DISABLED: "1",
    },
    stdio: ["pipe", "pipe", "ignore"],
    shell: false,
  })
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()))
  let nextId = 0
  const pending = new Map<number, (value: Reply) => void>()
  const events: { event: string; status: string; method: string; turn: string | null | undefined }[] = []
  let receiveTurn: ((value: unknown) => void) | undefined
  const reader = createInterface({ input: child.stdout })
  reader.on("line", (line) => {
    if (line.length > 2 * 1024 * 1024) return
    try {
      const message = wire.safeParse(JSON.parse(line))
      if (!message.success) return
      const { id, method, result, error, params } = message.data
      if (id !== undefined && method) {
        send({ id, error: { code: -32601, message: "Managed members do not service interactive requests" } })
      } else if (id !== undefined) {
        pending.get(id)?.({ result, error })
      } else if (method === "turn/completed") {
        receiveTurn?.(params)
      } else if (method === "hook/started" || method === "hook/completed") {
        const report = hookEvent.safeParse(params)
        if (
          report.success &&
          /\/hooks\/[^/]*-atomic-[^/]*\.json$/.test(report.data.run.sourcePath) &&
          events.length < 64
        ) {
          events.push({
            event: report.data.run.eventName,
            status: report.data.run.status,
            method,
            turn: report.data.turnId,
          })
        }
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
    }
  })
  child.stdin.on("error", () => child.kill())
  child.on("error", () => reader.close())
  function send(message: Readonly<Record<string, unknown>>) {
    child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  async function bounded<T>(promise: Promise<T>, timeout: number) {
    const controller = new AbortController()
    const failure = () => {
      throw capability("The local Codex app-server did not complete the requested operation.")
    }
    try {
      return await Promise.race([
        promise,
        exited.then(failure),
        delay(timeout, undefined, { signal: controller.signal }).then(failure),
      ])
    } finally {
      controller.abort()
    }
  }
  async function request(method: string, params: Readonly<Record<string, unknown>>) {
    const id = ++nextId
    try {
      const reply = await bounded(
        new Promise<Reply>((resolve) => {
          pending.set(id, resolve)
          send({ id, method, params })
        }),
        15000,
      )
      if (reply.error !== undefined) {
        const detail = rpcError.safeParse(reply.error)
        throw capability(
          detail.success
            ? `The local Codex app-server rejected ${method}: ${detail.data.code} ${detail.data.message}`
            : `The local Codex app-server rejected ${method}: ${JSON.stringify(reply.error).slice(0, 512)}`,
        )
      }
      if (reply.result === undefined) throw capability(`The local Codex app-server rejected ${method}.`)
      return reply.result
    } finally {
      pending.delete(id)
    }
  }

  return {
    pid: child.pid,
    events,
    async initialize() {
      await request("initialize", {
        clientInfo: { name: "omo-atomic-teammode", version: "1" },
        capabilities: { experimentalApi: true },
      })
      send({ method: "initialized" })
    },
    async checkCwd(cwd: string) {
      checkRecorder(await request("hooks/list", { cwds: [cwd] }), cwd, bundle, false)
    },
    async open(cwd: string) {
      const response = threadStart.safeParse(await request("thread/start", { cwd }))
      if (!response.success || (await realpath(response.data.cwd)) !== cwd)
        throw capability("Codex did not launch in the verified sandbox.")
      const threadId = response.data.thread.id
      checkRecorder(await request("hooks/list", { threadId }), cwd, bundle, true)
      return threadId
    },
    async turn(threadId: string, text: string) {
      const result = bounded(
        new Promise<unknown>((resolve) => {
          receiveTurn = resolve
        }),
        300000,
      )
      void result.catch(() => undefined)
      try {
        await request("turn/start", { threadId, input: [{ type: "text", text }] })
        const finished = completion.safeParse(await result)
        if (!finished.success || finished.data.threadId !== threadId)
          throw capability("Managed member's turn did not complete.")
        await request("thread/archive", { threadId })
        return finished.data.turn.id
      } finally {
        receiveTurn = undefined
      }
    },
    async close() {
      child.stdin.end()
      child.kill("SIGTERM")
      const controller = new AbortController()
      try {
        await Promise.race([
          exited,
          delay(1000, undefined, { signal: controller.signal }).then(() => child.kill("SIGKILL")),
        ])
      } finally {
        controller.abort()
      }
      await exited
    },
  }
}
