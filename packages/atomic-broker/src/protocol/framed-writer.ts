export type FramedWriteEntry = {
  readonly frame: string
  readonly onStart?: () => void
  readonly onDone?: (err?: Error | null) => void
}

type FramedWritable = {
  readonly destroyed: boolean
  readonly writable: boolean
  readonly writableEnded: boolean
  readonly writableNeedDrain: boolean
  readonly writableLength: number
  readonly writableHighWaterMark: number
  write(chunk: string, callback?: (error: Error | null | undefined) => void): boolean
  pause(): unknown
  resume(): unknown
  once(event: "drain", listener: () => void): unknown
  destroy(): unknown
}

type FramedWriterOptions = {
  readonly pauseOnBackpressure?: boolean
  readonly platform?: NodeJS.Platform
}

function closedSocketError(): Error {
  return Object.assign(new Error("socket closed"), { code: "ERR_STREAM_DESTROYED" })
}

/**
 * Queues and batches line-framed writes on a Unix socket or Windows named pipe.
 * Defers queued flushes to a timer turn on Windows to avoid Bun 1.4.4 named-pipe stalls
 * when chaining `write()` inside a write callback (oven-sh/bun#49310).
 */
export function createFramedWriter(socket: FramedWritable, options: FramedWriterOptions = {}) {
  const pauseOnBackpressure = options.pauseOnBackpressure ?? false
  const platform = options.platform ?? process.platform
  const queue: FramedWriteEntry[] = []
  let pausedForWrite = false
  let scheduled = false
  let writing = false
  let disposed = false
  let flushTimer: ReturnType<typeof setTimeout> | undefined

  const failQueued = (error: Error): void => {
    for (const item of queue.splice(0)) item.onDone?.(error)
  }

  const scheduleFlush = (): void => {
    if (disposed || writing || scheduled || queue.length === 0 || socket.destroyed) return
    scheduled = true
    if (platform === "win32") {
      flushTimer = setTimeout(() => {
        flushTimer = undefined
        flushWrites()
      }, 0)
      flushTimer.unref?.()
    } else {
      queueMicrotask(flushWrites)
    }
  }

  const flushWrites = (): void => {
    scheduled = false
    if (disposed || writing || queue.length === 0) return
    if (socket.destroyed || !socket.writable || socket.writableEnded) {
      failQueued(closedSocketError())
      return
    }
    const batch = queue.splice(0)
    const payload = batch.length === 1 && batch[0] ? batch[0].frame : batch.map((item) => item.frame).join("")
    writing = true
    try {
      const flushed = socket.write(payload, (err) => {
        writing = false
        for (const item of batch) item.onDone?.(err)
        scheduleFlush()
      })
      if (!socket.destroyed) {
        for (const item of batch) item.onStart?.()
      }
      if (
        pauseOnBackpressure &&
        !flushed &&
        socket.writableNeedDrain &&
        socket.writableLength >= socket.writableHighWaterMark &&
        !pausedForWrite
      ) {
        pausedForWrite = true
        socket.pause()
        socket.once("drain", () => {
          pausedForWrite = false
          if (!socket.destroyed) socket.resume()
        })
      }
    } catch (err) {
      writing = false
      const failure = err instanceof Error ? err : new Error(String(err))
      for (const item of batch) item.onDone?.(failure)
      socket.destroy()
    }
  }

  return {
    enqueue(entry: FramedWriteEntry): void {
      if (disposed || socket.destroyed || !socket.writable || socket.writableEnded) {
        entry.onDone?.(closedSocketError())
        return
      }
      queue.push(entry)
      scheduleFlush()
    },
    dispose(): void {
      disposed = true
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer)
        flushTimer = undefined
      }
      scheduled = false
      failQueued(closedSocketError())
    },
  }
}
