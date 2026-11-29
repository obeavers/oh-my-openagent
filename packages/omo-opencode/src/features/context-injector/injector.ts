import type { Message, Part } from "@opencode-ai/sdk"
import { isRealUserMessage, isRealUserTextPart, log } from "../../shared"
import { getMainSessionID } from "../claude-code-session-state"
import type { ContextCollector } from "./collector"

interface OutputPart {
  type: string
  text?: string
  [key: string]: unknown
}

interface InjectionResult {
  injected: boolean
  contextLength: number
}

export function injectPendingContext(
  collector: ContextCollector,
  sessionID: string,
  parts: OutputPart[],
): InjectionResult {
  if (!collector.hasPending(sessionID)) {
    return { injected: false, contextLength: 0 }
  }

  const textPartIndex = parts.findIndex(isRealUserTextPart)
  if (textPartIndex === -1) {
    return { injected: false, contextLength: 0 }
  }

  const pending = collector.consume(sessionID)
  const originalText = parts[textPartIndex].text ?? ""
  parts[textPartIndex].text = `${pending.merged}\n\n---\n\n${originalText}`

  return {
    injected: true,
    contextLength: pending.merged.length,
  }
}

interface ChatMessageInput {
  sessionID: string
  agent?: string
  model?: { providerID: string; modelID: string }
  messageID?: string
}

interface ChatMessageOutput {
  message: Record<string, unknown>
  parts: OutputPart[]
}

export function createContextInjectorHook(collector: ContextCollector) {
  return {
    "chat.message": async (input: ChatMessageInput, output: ChatMessageOutput): Promise<void> => {
      const result = injectPendingContext(collector, input.sessionID, output.parts)
      if (result.injected) {
        log("[context-injector] Injected pending context via chat.message", {
          sessionID: input.sessionID,
          contextLength: result.contextLength,
        })
      }
    },
  }
}

interface MessageWithParts {
  info: Message
  parts: Part[]
}

type MessagesTransformHook = {
  "experimental.chat.messages.transform"?: (
    input: Record<string, never>,
    output: { messages: MessageWithParts[] },
  ) => Promise<void>
}

function getSessionIDFromMessageInfo(info: Message): string | undefined {
  return "sessionID" in info && typeof info.sessionID === "string" ? info.sessionID : undefined
}

export function findLatestContextTarget(messages: readonly MessageWithParts[]) {
  const message = messages.findLast(({ info }) => info.role === "user")
  if (message === undefined || !isRealUserMessage(message)) return undefined
  const textIndex = message.parts.findIndex(
    (part) => part.type === "text" && part.text.length > 0 && isRealUserTextPart(part),
  )
  return textIndex < 0 ? undefined : { message, textIndex }
}

export function createContextInjectorMessagesTransformHook(
  collector: ContextCollector,
  partIdPrefix = "prt_synthetic_hook",
): MessagesTransformHook {
  return {
    "experimental.chat.messages.transform": async (_input, output) => {
      const target = findLatestContextTarget(output.messages)
      if (target === undefined) return
      const { message: lastUserMessage, textIndex: textPartIndex } = target
      const messageSessionID = getSessionIDFromMessageInfo(lastUserMessage.info)
      const sessionID = messageSessionID ?? getMainSessionID()
      if (!sessionID) {
        return
      }

      const hasPending = collector.hasPending(sessionID)
      if (!hasPending) {
        return
      }

      const pending = collector.consume(sessionID)
      if (!pending.hasContent) {
        return
      }

      const syntheticPart = {
        id: `${partIdPrefix}_${sessionID}`,
        messageID: lastUserMessage.info.id,
        sessionID: messageSessionID ?? "",
        type: "text" as const,
        text: pending.merged,
        synthetic: true,
      }

      lastUserMessage.parts.splice(textPartIndex, 0, syntheticPart as Part)

      log("[context-injector] Inserted synthetic part with hook content", {
        sessionID,
        contentLength: pending.merged.length,
      })
    },
  }
}
