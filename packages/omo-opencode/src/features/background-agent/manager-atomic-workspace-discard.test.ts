/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { tmpdir } from "node:os"

import type { PluginInput } from "@opencode-ai/plugin"

import { BackgroundManager } from "./manager"

type Create = (
  manager: () => BackgroundManager,
  taskId: () => string,
) => Promise<{ data?: { id: string }; error?: string }>

function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`waited 2s for ${label}, never happened`)), 2_000)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

async function launchIsolated(create: Create) {
  let resolveDiscard: () => void = () => {}
  const discarded = new Promise<void>((resolve) => {
    resolveDiscard = resolve
  })
  const attached: string[] = []
  let taskId = ""
  const client = {
    session: {
      get: async ({ path }: { path: { id: string } }) => ({ data: { id: path.id, directory: tmpdir() } }),
      create: () =>
        create(
          () => manager,
          () => taskId,
        ),
      abort: async () => ({ data: {} }),
      promptAsync: async () => ({ data: {} }),
    },
  }
  const manager: BackgroundManager = new BackgroundManager({
    pluginContext: { client: client as unknown as PluginInput["client"], directory: tmpdir() } as PluginInput,
    atomicTaskAdmission: async () => ({
      kind: "workspace" as const,
      cwd: `${tmpdir()}/sandbox`,
      attach: async (sessionId: string) => {
        attached.push(sessionId)
      },
      discard: async () => {
        resolveDiscard()
      },
    }),
  })
  const task = await manager.launch({
    description: "Isolated child",
    prompt: "Do work",
    agent: "sisyphus-junior",
    parentSessionId: "parent-session",
    parentMessageId: "parent-message",
  })
  taskId = task.id
  return { manager, discarded, attached }
}

describe("BackgroundManager Atomic task workspace on an unlaunched child", () => {
  test.each<[string, Create]>([
    ["session creation returns an error", async () => ({ error: "boom" })],
    [
      "session creation throws",
      async () => {
        throw new Error("network down")
      },
    ],
    [
      "the task is cancelled while its session is being created",
      async (manager, taskId) => {
        const task = manager().getTask(taskId())
        if (task) task.status = "cancelled"
        return { data: { id: "child-session" } }
      },
    ],
  ])("#given an isolated child #when %s #then the prepared workspace is discarded", async (_label, create) => {
    // given
    const { manager, discarded, attached } = await launchIsolated(create)

    // when
    await withTimeout(discarded, "the workspace discard")

    // then
    expect(attached).toEqual([])
    await manager.shutdown()
  })
})
