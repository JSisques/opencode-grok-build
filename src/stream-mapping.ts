import type { SessionUpdate, StopReason } from "@agentclientprotocol/sdk";
import type { Usage } from "@agentclientprotocol/sdk/unstable";
import type {
  LanguageModelV3FinishReason,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from "@ai-sdk/provider";

type OpenPart = {
  kind: "text" | "reasoning";
  id: string;
  messageId: string | null;
};

export interface StreamMapper {
  /** Maps one ACP `session/update` payload to the stream parts it produces (possibly none). */
  map(update: SessionUpdate): LanguageModelV3StreamPart[];
  /** Ends any open text or reasoning part. Idempotent. */
  finish(): LanguageModelV3StreamPart[];
}

/**
 * Maps ACP session updates to AI SDK stream parts for one model step.
 * Only `agent_message_chunk` (text) and `agent_thought_chunk` (reasoning) produce parts;
 * every other update type, including tool calls, is ignored.
 */
export function createStreamMapper(): StreamMapper {
  let open: OpenPart | null = null;
  let nextId = 0;

  const close = (): LanguageModelV3StreamPart[] => {
    if (!open) return [];
    const { kind, id } = open;
    open = null;
    return kind === "text" ? [{ type: "text-end", id }] : [{ type: "reasoning-end", id }];
  };

  return {
    map(update) {
      if (update.sessionUpdate !== "agent_message_chunk" && update.sessionUpdate !== "agent_thought_chunk") {
        return [];
      }
      if (update.content.type !== "text") return [];

      const kind = update.sessionUpdate === "agent_message_chunk" ? "text" : "reasoning";
      const messageId = update.messageId ?? null;
      const parts: LanguageModelV3StreamPart[] = [];

      if (open && (open.kind !== kind || open.messageId !== messageId)) parts.push(...close());
      if (!open) {
        const id = `${kind}-${nextId++}`;
        open = { kind, id, messageId };
        parts.push(kind === "text" ? { type: "text-start", id } : { type: "reasoning-start", id });
      }
      parts.push(
        kind === "text"
          ? { type: "text-delta", id: open.id, delta: update.content.text }
          : { type: "reasoning-delta", id: open.id, delta: update.content.text },
      );
      return parts;
    },
    finish() {
      return close();
    },
  };
}

const FINISH_REASONS: Record<string, LanguageModelV3FinishReason["unified"]> = {
  end_turn: "stop",
  max_tokens: "length",
  refusal: "content-filter",
  max_turn_requests: "other",
  cancelled: "other",
};

/** Maps an ACP stop reason to an AI SDK finish reason; unknown strings become `other`. */
export function mapStopReason(reason: string): LanguageModelV3FinishReason {
  return { unified: FINISH_REASONS[reason] ?? "other", raw: reason };
}

/**
 * A prompt result as the runner receives it. The stable ACP `PromptResponse` has no usage
 * field; the unstable one adds `usage` (experimental, may be null). Both are accepted.
 */
export type AcpPromptResult = {
  stopReason: StopReason;
  usage?: Usage | null;
};

/**
 * Maps prompt-result usage to AI SDK usage. ACP does not separate cached from uncached input
 * tokens, nor text from reasoning output tokens, so those stay undefined rather than guessed.
 */
export function mapUsage(result: AcpPromptResult): LanguageModelV3Usage {
  const usage = result.usage;
  return {
    inputTokens: {
      total: usage?.inputTokens,
      noCache: undefined,
      cacheRead: usage?.cachedReadTokens ?? undefined,
      cacheWrite: usage?.cachedWriteTokens ?? undefined,
    },
    outputTokens: {
      total: usage?.outputTokens,
      text: undefined,
      reasoning: usage?.thoughtTokens ?? undefined,
    },
  };
}