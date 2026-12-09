import { describe, expect, test } from "bun:test"
import { createFramedWriter } from "./framed-writer"

function fakeSocket(
  overrides: {
    writeResult?: boolean
    writableNeedDrain?: boolean
    writableLength?: number
    writableHighWaterMark?: number
    throwOnWrite?: Error
    deferCallback?: boolean
  } = {},
) {
  const written: string[] = []
  const pendingCallbacks: ((err?: Error | null) => void)[] = []
  const writeWaiters: (() => void)[] = []
  let drainListener: (() => void) | undefined
  let paused = 0
  let resumed = 0
  let destroyed = false
  const socket = {
    get destroyed() {
      return destroyed
    },
    writable: true,
    writableEnded: false,
    writableNeedDrain: overrides.writableNeedDrain ?? false,
    writableLength: overrides.writableLength ?? 0,
    writableHighWaterMark: overrides.writableHighWaterMark ?? 16,
    write(chunk: string, cb?: (err?: Error | null) => void) {
      if (overrides.throwOnWrite) throw overrides.throwOnWrite
      written.push(chunk)
      if (overrides.deferCallback) {
        if (cb) pendingCallbacks.push(cb)
      } else {
        cb?.(null)
      }
      writeWaiters.shift()?.()
      return overrides.writeResult ?? true
    },
    pause() {
      paused += 1
    },
    resume() {
      resumed += 1
    },
    once(event: "drain", listener: () => void) {
      if (event === "drain") drainListener = listener
    },
    destroy() {
      destroyed = true
    },
  }
  return {
    socket,
    written,
    pendingCallbacks,
    nextWrite: () =>
      new Promise<void>((resolve) => {
        writeWaiters.push(resolve)
      }),
    emitDrain: () => drainListener?.(),
    counts: () => ({ paused, resumed, destroyed }),
  }
}

function nextImmediate(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve)
  })
}

describe("framed writer", () => {
  test("#given multiple frames enqueued in the same turn #when flushed #then they batch into a single socket write with ordered callbacks", async () => {
    // given
    const { socket, written } = fakeSocket()
    const writer = createFramedWriter(socket, { platform: "linux" })
    const events: string[] = []

    // when
    writer.enqueue({
      frame: '{"id":1}\n',
      onStart: () => events.push("start:1"),
      onDone: (err) => events.push(`done:1:${err ?? "ok"}`),
    })
    writer.enqueue({
      frame: '{"id":2}\n',
      onStart: () => events.push("start:2"),
      onDone: (err) => events.push(`done:2:${err ?? "ok"}`),
    })
    await Promise.resolve()

    // then
    expect(written).toEqual(['{"id":1}\n{"id":2}\n'])
    expect(events).toEqual(["done:1:ok", "done:2:ok", "start:1", "start:2"])
  })

  test("#given pauseOnBackpressure enabled and a saturated socket #when write returns false #then socket pauses until drain", async () => {
    // given
    const { socket, emitDrain, counts } = fakeSocket({
      writeResult: false,
      writableNeedDrain: true,
      writableLength: 32,
      writableHighWaterMark: 16,
    })
    const writer = createFramedWriter(socket, { pauseOnBackpressure: true, platform: "linux" })

    // when
    writer.enqueue({ frame: "payload\n" })
    await Promise.resolve()
    const beforeDrain = counts()
    emitDrain()
    const afterDrain = counts()

    // then
    expect(beforeDrain).toEqual({ paused: 1, resumed: 0, destroyed: false })
    expect(afterDrain).toEqual({ paused: 1, resumed: 1, destroyed: false })
  })

  test("#given Windows named-pipe scheduling #when frames are enqueued #then flushes defer to a timer turn and chain across writes", async () => {
    // given
    const { socket, written, pendingCallbacks, nextWrite } = fakeSocket({ deferCallback: true })
    const writer = createFramedWriter(socket, { platform: "win32" })
    const done: string[] = []

    // when
    const firstWrite = nextWrite()
    writer.enqueue({ frame: "a\n", onDone: () => done.push("a") })
    await Promise.resolve()
    const afterMicrotask = [...written]
    await firstWrite
    const secondWrite = nextWrite()
    writer.enqueue({ frame: "b\n", onDone: () => done.push("b") })
    pendingCallbacks.shift()?.(null)
    await secondWrite
    pendingCallbacks.shift()?.(null)

    // then
    expect(afterMicrotask).toEqual([])
    expect(written).toEqual(["a\n", "b\n"])
    expect(done).toEqual(["a", "b"])
  })

  test("#given socket.write throws synchronously #when flushed #then queued entries receive the error and socket is destroyed", async () => {
    // given
    const boom = new Error("EPIPE")
    const { socket, counts } = fakeSocket({ throwOnWrite: boom })
    const writer = createFramedWriter(socket, { platform: "linux" })
    const errors: (Error | null | undefined)[] = []

    // when
    writer.enqueue({ frame: "a\n", onDone: (err) => errors.push(err) })
    await Promise.resolve()

    // then
    expect(errors).toEqual([boom])
    expect(counts().destroyed).toBe(true)
  })

  test("#given queued frames and a disposed writer #when disposed or enqueued afterward #then pending and new callbacks receive a closed error without writing", async () => {
    // given
    const { socket, written } = fakeSocket()
    const writer = createFramedWriter(socket, { platform: "win32" })
    const errors: (Error | null | undefined)[] = []

    // when
    writer.enqueue({ frame: "pending\n", onDone: (err) => errors.push(err) })
    writer.dispose()
    writer.enqueue({ frame: "after\n", onDone: (err) => errors.push(err) })
    await nextImmediate()
    await nextImmediate()

    // then
    expect(written).toEqual([])
    expect(errors).toHaveLength(2)
    expect(errors.every((err) => err instanceof Error && err.message === "socket closed")).toBe(true)
  })
})
