import type { SessionUpdate, StopReason } from "@agentclientprotocol/sdk";
import type { Usage } from "@agentclientprotocol/sdk/unstable";
import type {
  JSONObject,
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
 * field; the unstable one adds `usage` (experimental, may be null). Both are accepted, along
 * with the reserved `_meta`, where Grok Build reports its usage.
 */
export type AcpPromptResult = {
  stopReason: StopReason;
  usage?: Usage | null;
  _meta?: { [key: string]: unknown } | null;
};

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Maps prompt-result usage to AI SDK usage. Grok Build reports usage in `result._meta.usage`
 * (untyped; only finite numbers are trusted) and does not send the experimental ACP `usage`,
 * which stays the fallback. Grok does not split output tokens into text and reasoning counts,
 * and its cache fields do not document whether uncached input equals `total - cacheRead`, so
 * `text` and `noCache` stay undefined rather than guessed. `raw` carries Grok's full usage
 * object (cost ticks, model calls, per-model breakdown); it came from the ACP wire, so it is
 * JSON-compatible by construction.
 */
export function mapUsage(result: AcpPromptResult): LanguageModelV3Usage {
  const meta = result._meta?.usage;
  const grok = typeof meta === "object" && meta !== null && !Array.isArray(meta) ? (meta as JSONObject) : undefined;
  const acp = grok ? undefined : result.usage;
  const mapped: LanguageModelV3Usage = {
    inputTokens: {
      total: grok ? finiteNumber(grok.inputTokens) : acp?.inputTokens,
      noCache: undefined,
      cacheRead: grok ? finiteNumber(grok.cachedReadTokens) : (acp?.cachedReadTokens ?? undefined),
      cacheWrite: grok ? finiteNumber(grok.cacheCreationTokens) : (acp?.cachedWriteTokens ?? undefined),
    },
    outputTokens: {
      total: grok ? finiteNumber(grok.outputTokens) : acp?.outputTokens,
      text: undefined,
      reasoning: grok ? finiteNumber(grok.reasoningTokens) : (acp?.thoughtTokens ?? undefined),
    },
  };
  if (grok) mapped.raw = grok;
  return mapped;
}