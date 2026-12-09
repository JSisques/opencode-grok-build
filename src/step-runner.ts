import type { SessionNotification } from "@agentclientprotocol/sdk";
import type {
  LanguageModelV3CallOptions,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
} from "@ai-sdk/provider";
import { type AcpSessions } from "./acp.js";
import { type StepRunner } from "./language-model.js";
import { toAcpPrompt } from "./prompt.js";
import { createStreamMapper, mapStopReason, mapUsage } from "./stream-mapping.js";

/** Where one model call runs: the OpenCode session that `AcpSessions` maps to a Grok session. */
export interface TurnTarget {
  readonly sessionID: string;
  readonly cwd: string;
  /** The selected variant's reasoning effort, when the model call carries one. */
  readonly effort?: string;
}

/** Resolves the target of one model call; the session ID comes from the request headers (issue #6, T4.4). */
export type TurnResolver = (options: LanguageModelV3CallOptions) => Promise<TurnTarget>;

/**
 * Runs one model step through Grok Build: sends the ACP prompt, maps `session/update` to stream
 * parts and ends the stream with the prompt result. The model instance is shared across OpenCode
 * sessions, so the runner keeps no state of its own; `AcpSessions` holds the session state.
 */
export class AcpStepRunner implements StepRunner {
  constructor(
    private readonly sessions: AcpSessions,
    private readonly resolveTurn: TurnResolver,
  ) {}

  async stream(modelId: string, options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    // Failures before the stream exists reject with the same error, unwrapped.
    const { sessionID, cwd, effort } = await this.resolveTurn(options);
    const prompt = toAcpPrompt(options.prompt);
    const session = await this.sessions.open(sessionID, { cwd, model: modelId, effort });

    const mapper = createStreamMapper();
    let controller!: ReadableStreamDefaultController<LanguageModelV3StreamPart>;
    let done = false;

    const cleanup = () => {
      session.agent.updates.delete(onUpdate);
      session.signal.removeEventListener("abort", onProcessDied);
      options.abortSignal?.removeEventListener("abort", onRequestAborted);
      session.release();
    };

    const close = () => {
      if (done) return;
      done = true;
      cleanup();
      controller.close();
    };

    const onUpdate = (notification: SessionNotification) => {
      if (done || notification.sessionId !== session.sessionId) return;
      for (const part of mapper.map(notification.update)) controller.enqueue(part);
    };

    const onProcessDied = () => {
      if (done) return;
      controller.enqueue({ type: "error", error: session.signal.reason });
      close();
    };

    // The connection may already be gone when the process died; a rejected notification is fine.
    const cancelPrompt = () => {
      void session.agent.connection.agent.notify("session/cancel", { sessionId: session.sessionId }).catch(() => {});
    };

    // Grok answers the pending prompt with `cancelled`; that result ends the stream normally.
    const onRequestAborted = () => {
      if (!done) cancelPrompt();
    };

    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start(streamController) {
        controller = streamController;
        controller.enqueue({ type: "stream-start", warnings: [] });
        session.agent.updates.add(onUpdate);
        if (session.signal.aborted) {
          onProcessDied();
          return;
        }
        session.signal.addEventListener("abort", onProcessDied, { once: true });
        if (options.abortSignal?.aborted) onRequestAborted();
        else options.abortSignal?.addEventListener("abort", onRequestAborted, { once: true });

        session.agent.connection.agent
          .request("session/prompt", { sessionId: session.sessionId, prompt })
          .then(
            (result) => {
              if (done) return;
              for (const part of mapper.finish()) controller.enqueue(part);
              controller.enqueue({ type: "finish", finishReason: mapStopReason(result.stopReason), usage: mapUsage(result) });
              close();
            },
            (error: unknown) => {
              // Grok Build errors (plan limits included) reach the consumer as-is; never retried.
              if (done) return;
              controller.enqueue({ type: "error", error });
              close();
            },
          );
      },
      cancel() {
        // The consumer stopped reading: the cancel algorithm closed the controller, so only
        // cleanup and the ACP cancel remain.
        if (done) return;
        done = true;
        cleanup();
        cancelPrompt();
      },
    });
    return { stream };
  }
}