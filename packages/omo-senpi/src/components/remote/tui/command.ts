import type { SenpiExtensionAPI } from "../../../extension/types"
import type { OmoRunner } from "./run-omo"

export function registerRemoteCommand(
  pi: SenpiExtensionAPI,
  options: { readonly run?: OmoRunner; readonly env?: Readonly<Record<string, string | undefined>> } = {},
): void {
  const omoBin = (options.env ?? process.env)["OMO_BIN"]
  const shutdown = new AbortController()
  pi.on("session_shutdown", () => shutdown.abort())
  pi.registerCommand("remote", {
    description: "Devices and sessions on this account's other devices: list, open, send, interrupt, attach.",
    argumentHint: "[devices|sessions|open|send|interrupt|close|attach ...]",
    handler: async (args: string, ctx: unknown) => {
      const { createRemoteCommandHandler } = await import("#omo-device-service-runtime")
      if (shutdown.signal.aborted) return
      await createRemoteCommandHandler({
        ...(options.run === undefined ? {} : { run: options.run }),
        ...(omoBin === undefined ? {} : { omoBin }),
        signal: shutdown.signal,
      })(args, ctx)
    },
  })
}
