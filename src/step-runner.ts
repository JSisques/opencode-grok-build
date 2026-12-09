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
 * The ACP connection closes when the process's stdout ends, before Node reports the exit, so a
 * pending prompt can reject while the real process error does not exist yet. process.ts waits a
 * 200 ms stderr grace after its exit event before aborting the signal, so this bound covers the
 * whole death path; past it the rejection is reported as-is.
 */
const PROCESS_EXIT_GRACE_MS = 500;

/**
 * Runs one model step through Grok Build: sends the ACP prompt, maps `session/update` to stream
 * parts and ends the stream with the prompt result. The model instance is shared across OpenCode
 * sessions; the runner only chains turns per session, `AcpSessions` holds the session state.
 */
export class AcpStepRunner implements StepRunner {
  /**
   * The last turn queued per OpenCode session. Overlapping calls on one session share a single
   * Grok session and each listener would receive both turns' updates (review R3-001), so a call
   * waits for the session's previous turn to end. The entry is removed when the last queued turn
   * ends, so the map never grows.
   */
  private readonly turns = new Map<string, Promise<void>>();

  constructor(
    private readonly sessions: AcpSessions,
    private readonly resolveTurn: TurnResolver,
  ) {}

  async stream(modelId: string, options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    // Failures before the stream exists reject with the same error, unwrapped.
    const { sessionID, cwd, effort } = await this.resolveTurn(options);
    const prompt = toAcpPrompt(options.prompt);

    // Serialize turns on this OpenCode session: claim the session's chain slot and wait for the
    // previous turn to end before opening the session and sending the prompt (R3-001).
    const previous = this.turns.get(sessionID) ?? Promise.resolve();
    let releaseChain!: () => void;
    const myTurn = new Promise<void>((resolve) => { releaseChain = resolve; });
    this.turns.set(sessionID, myTurn);
    await previous;

    // A failed open must release the chain slot, or the next turn would wait forever.
    const session = await this.sessions.open(sessionID, { cwd, model: modelId, effort }).catch((error: unknown) => {
      if (this.turns.get(sessionID) === myTurn) this.turns.delete(sessionID);
      releaseChain();
      throw error;
    });

    const mapper = createStreamMapper();
    let controller!: ReadableStreamDefaultController<LanguageModelV3StreamPart>;
    let done = false;

    const cleanup = () => {
      session.agent.updates.delete(onUpdate);
      session.signal.removeEventListener("abort", onProcessDied);
      options.abortSignal?.removeEventListener("abort", onRequestAborted);
      session.release();
      if (this.turns.get(sessionID) === myTurn) this.turns.delete(sessionID);
      releaseChain();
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

    const finishWithError = (error: unknown) => {
      if (done) return;
      for (const part of mapper.finish()) controller.enqueue(part);
      controller.enqueue({ type: "error", error });
      close();
    };

    const onProcessDied = () => finishWithError(session.signal.reason);

    // The connection may already be gone when the process died; a rejected notification is fine.
    const cancelPrompt = () => {
      void session.agent.connection.agent.notify("session/cancel", { sessionId: session.sessionId }).catch(() => {});
    };

    // Grok answers the pending prompt with `cancelled`; that result ends the stream normally.
    const onRequestAborted = () => {
      if (!done) cancelPrompt();
    };

    const finishCancelled = () => {
      for (const part of mapper.finish()) controller.enqueue(part);
      controller.enqueue({
        type: "finish",
        finishReason: mapStopReason("cancelled"),
        usage: mapUsage({ stopReason: "cancelled" }),
      });
      close();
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
        if (options.abortSignal?.aborted) {
          // The request was aborted before the prompt went out: sending it would run a billed
          // turn that the early `session/cancel` never reaches. End the stream cancelled instead.
          finishCancelled();
          return;
        }
        options.abortSignal?.addEventListener("abort", onRequestAborted, { once: true });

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
              if (done) return;
              if (!session.agent.connection.signal.aborted) {
                // A genuine Grok error response (plan limits included) reaches the consumer as-is; never retried.
                finishWithError(error);
                return;
              }
              // The connection closed with the process's stdout, before Node reported the exit,
              // so the real error may not exist yet: onProcessDied reports the process signal's
              // reason when it aborts. If the process does not go down within the bound, report
              // this rejection as-is.
              const timer = setTimeout(() => finishWithError(error), PROCESS_EXIT_GRACE_MS);
              session.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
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