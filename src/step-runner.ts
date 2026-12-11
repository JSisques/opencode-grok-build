import type { ContentBlock, SessionNotification, SessionUpdate } from "@agentclientprotocol/sdk";
import type {
  LanguageModelV3CallOptions,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
  LanguageModelV3ToolResultPart,
} from "@ai-sdk/provider";
import { type AcpSessions, type TurnSession } from "./acp.js";
import { type StepRunner } from "./language-model.js";
import { toAcpPrompt, toCallToolResult, trailingToolResults } from "./prompt.js";
import { type AcpPromptResult, createStreamMapper, mapStopReason, mapUsage, type StreamMapper } from "./stream-mapping.js";
import { type HeldCall, toBridgeTools } from "./tool-bridge.js";
import { type MatchedCall, ToolCallMatcher } from "./tool-matcher.js";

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

/** The answer to a held call when OpenCode's next step carries no result for it (issue #7, A4). */
const NO_RESULT = "OpenCode did not return a result for this tool call";
const NO_RESULT_ERROR = { content: [{ type: "text" as const, text: NO_RESULT }], isError: true };

/** The answer to held calls when the turn is cancelled (issue #9). */
const CANCELLED_ERROR = { content: [{ type: "text" as const, text: "OpenCode cancelled this tool call" }], isError: true };

/**
 * How long a cancelled prompt may take to end after `session/cancel`. Past it the process is stopped, so
 * the old prompt's late updates cannot reach the next turn; that turn resumes the session in a new process.
 */
const CANCEL_DEADLINE_MS = 10_000;

export interface StepRunnerOptions {
  readonly cancelDeadlineMs?: number;
}

/**
 * Runs model steps through Grok Build. A step sends the ACP prompt, maps `session/update` to stream
 * parts and ends with the prompt result. When Grok calls an OpenCode tool through the bridge, the
 * step ends with that tool call instead and the prompt stays in flight; the next step for the
 * session carries OpenCode's result, which answers the held call, and streams the rest of the same
 * prompt (issue #7, S3). The model instance is shared across OpenCode sessions; the runner only
 * chains turns per session, `AcpSessions` holds the session state.
 */
export class AcpStepRunner implements StepRunner {
  /**
   * The last turn queued per OpenCode session. Overlapping calls on one session share a single
   * Grok session and each listener would receive both turns' updates (review R3-001), so a call
   * waits for the session's previous turn to end. The entry is removed when the last queued turn
   * ends, so the map never grows.
   */
  private readonly turns = new Map<string, Promise<void>>();
  /** Turns whose step ended with a tool call, per OpenCode session, waiting for OpenCode's result. */
  private readonly waiting = new Map<string, Turn>();

  constructor(
    private readonly sessions: AcpSessions,
    private readonly resolveTurn: TurnResolver,
    private readonly options: StepRunnerOptions = {},
  ) {}

  async stream(modelId: string, options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    // Failures before the stream exists reject with the same error, unwrapped.
    const { sessionID, cwd, effort } = await this.resolveTurn(options);

    const waiting = this.waiting.get(sessionID);
    if (waiting !== undefined) {
      this.waiting.delete(sessionID);
      const result = trailingToolResults(options.prompt).find((part) => part.toolCallId === waiting.heldToolCallId);
      if (result !== undefined && !waiting.cancelled) return { stream: waiting.resume(result, options) };
      // OpenCode moved on without running the call (or the turn was cancelled): answer it and stop
      // that prompt. The new turn waits for it to end through the session chain below.
      waiting.abandon();
    }
    const prompt = toAcpPrompt(options.prompt);

    // Serialize turns on this OpenCode session: claim the session's chain slot and wait for the
    // previous turn to end before opening the session and sending the prompt (R3-001).
    const previous = this.turns.get(sessionID) ?? Promise.resolve();
    let releaseChain!: () => void;
    const myTurn = new Promise<void>((resolve) => { releaseChain = resolve; });
    this.turns.set(sessionID, myTurn);
    await previous;

    const endChain = () => {
      if (this.turns.get(sessionID) === myTurn) this.turns.delete(sessionID);
      releaseChain();
    };
    // A failed open must release the chain slot, or the next turn would wait forever.
    const session = await this.sessions.open(sessionID, { cwd, model: modelId, effort }).catch((error: unknown) => {
      endChain();
      throw error;
    });

    const turn: Turn = new Turn(
      session,
      {
        waiting: () => this.waiting.set(sessionID, turn),
        ended: () => {
          if (this.waiting.get(sessionID) === turn) this.waiting.delete(sessionID);
          endChain();
        },
      },
      this.options.cancelDeadlineMs ?? CANCEL_DEADLINE_MS,
    );
    return { stream: turn.start(prompt, options) };
  }
}

/** One step's stream: the doStream call currently reading the turn. */
interface Step {
  readonly controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>;
  readonly mapper: StreamMapper;
  readonly options: LanguageModelV3CallOptions;
  readonly onRequestAborted: () => void;
}

interface TurnEvents {
  /** The step ended with a tool call; the turn waits for OpenCode's result. */
  waiting(): void;
  /** The prompt is over; called once. */
  ended(): void;
}

/**
 * One ACP prompt, read by one or more steps. Holds the process lease from the prompt until its
 * end, including while a bridge call waits for OpenCode (issue #7, A3).
 */
class Turn {
  private readonly matcher = new ToolCallMatcher();
  private step: Step | undefined;
  /** Updates that arrive while no step reads the turn, mapped when the next step starts. */
  private backlog: SessionUpdate[] = [];
  private held: MatchedCall | undefined;
  /** The abort signal of the step that ended with the held call: an abort while the call is held cancels the turn. */
  private heldSignal: AbortSignal | undefined;
  private ended = false;
  private cancelling = false;
  private deadline: NodeJS.Timeout | undefined;

  constructor(
    private readonly session: TurnSession,
    private readonly events: TurnEvents,
    private readonly cancelDeadlineMs: number,
  ) {}

  get heldToolCallId(): string | undefined {
    return this.held?.toolCallId;
  }

  /** `session/cancel` was sent; the turn ends when Grok answers the prompt or the deadline passes. */
  get cancelled(): boolean {
    return this.cancelling;
  }

  /** The first step: sends the prompt. */
  start(prompt: ContentBlock[], options: LanguageModelV3CallOptions): ReadableStream<LanguageModelV3StreamPart> {
    return this.openStep(options, () => {
      const { session } = this;
      session.agent.updates.add(this.onUpdate);
      session.agent.bridge?.onCall(this.onBridgeCall);
      if (session.signal.aborted) {
        this.onProcessDied();
        return;
      }
      session.signal.addEventListener("abort", this.onProcessDied, { once: true });
      if (options.abortSignal?.aborted) {
        // The request was aborted before the prompt went out: sending it would run a billed
        // turn that the early `session/cancel` never reaches. End the stream cancelled instead.
        this.finish(mapStopReason("cancelled"), mapUsage({ stopReason: "cancelled" }));
        return;
      }
      session.agent.connection.agent
        .request("session/prompt", { sessionId: session.sessionId, prompt })
        .then(
          (result) => this.onPromptResult(result),
          (error: unknown) => this.onPromptError(error),
        );
    });
  }

  /** A later step: answers the held call with OpenCode's result and streams the rest of the prompt. */
  resume(result: LanguageModelV3ToolResultPart, options: LanguageModelV3CallOptions): ReadableStream<LanguageModelV3StreamPart> {
    return this.openStep(options, () => {
      this.unwatchHeldSignal();
      const held = this.held;
      this.held = undefined;
      held?.call.resolve(toCallToolResult(result.output));
      for (const update of this.backlog.splice(0)) this.onUpdate({ sessionId: this.session.sessionId, update });
      if (options.abortSignal?.aborted) this.cancel();
    });
  }

  /** OpenCode's next step brought no result: answer the held call as cancelled and cancel the prompt. */
  abandon(): void {
    this.cancel();
  }

  private openStep(options: LanguageModelV3CallOptions, begin: () => void): ReadableStream<LanguageModelV3StreamPart> {
    // The tools OpenCode offers for this step (S2).
    this.session.agent.bridge?.setTools(toBridgeTools(options.tools));
    return new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] });
        // Grok answers the pending prompt with `cancelled`; that result ends the stream normally.
        const onRequestAborted = () => {
          if (this.step === step) this.cancel();
        };
        const step: Step = { controller, mapper: createStreamMapper(), options, onRequestAborted };
        this.step = step;
        options.abortSignal?.addEventListener("abort", onRequestAborted, { once: true });
        begin();
      },
      cancel: () => {
        // The consumer stopped reading: the cancel algorithm closed the controller. The turn keeps the
        // session until Grok ends the prompt, so its late updates cannot reach the next turn.
        if (this.step === undefined || this.ended) return;
        this.detachStep();
        this.cancel();
      },
    });
  }

  private readonly onUpdate = (notification: SessionNotification) => {
    if (this.ended || notification.sessionId !== this.session.sessionId) return;
    const step = this.step;
    if (step === undefined) {
      this.backlog.push(notification.update);
      return;
    }
    for (const part of step.mapper.map(notification.update)) step.controller.enqueue(part);
    // A cancelled turn emits no more tool calls.
    if (this.cancelling) return;
    const matched = this.matcher.acp(notification.update);
    if (matched !== undefined) this.emitToolCall(matched);
  };

  private readonly onBridgeCall = (call: HeldCall) => {
    if (this.cancelling) {
      call.resolve(CANCELLED_ERROR);
      return;
    }
    // No step reads the turn (waiting on another call): nothing can run this call.
    if (this.ended || this.step === undefined) {
      call.resolve(NO_RESULT_ERROR);
      return;
    }
    const matched = this.matcher.mcp(call);
    if (matched !== undefined) this.emitToolCall(matched);
  };

  /** Ends the step with the held call as an OpenCode tool call; the prompt stays in flight (S3). */
  private emitToolCall(matched: MatchedCall): void {
    const step = this.step;
    if (step === undefined) {
      matched.call.resolve(NO_RESULT_ERROR);
      return;
    }
    this.held = matched;
    for (const part of step.mapper.finish()) step.controller.enqueue(part);
    step.controller.enqueue({
      type: "tool-call",
      toolCallId: matched.toolCallId,
      toolName: matched.toolName,
      input: JSON.stringify(matched.input ?? {}),
    });
    step.controller.enqueue({
      type: "finish",
      finishReason: { unified: "tool-calls", raw: undefined },
      usage: mapUsage({ stopReason: "end_turn" }),
    });
    this.detachStep();
    step.controller.close();
    this.events.waiting();
    // Some hosts abort the same signal while the tool runs; that abort cancels the turn.
    const signal = step.options.abortSignal;
    if (signal === undefined) return;
    if (signal.aborted) {
      this.cancel();
      return;
    }
    this.heldSignal = signal;
    signal.addEventListener("abort", this.onHeldAborted, { once: true });
  }

  private readonly onHeldAborted = () => {
    this.heldSignal = undefined;
    this.cancel();
  };

  private unwatchHeldSignal(): void {
    this.heldSignal?.removeEventListener("abort", this.onHeldAborted);
    this.heldSignal = undefined;
  }

  /**
   * Cancels the prompt once (issue #9): held calls get a cancellation result, `session/cancel` goes out,
   * and the turn ends when Grok answers the prompt. Past the deadline the process is stopped instead.
   */
  private cancel(): void {
    if (this.ended || this.cancelling) return;
    this.cancelling = true;
    this.unwatchHeldSignal();
    this.answerPendingCalls(CANCELLED_ERROR);
    this.backlog = [];
    this.cancelPrompt();
    this.deadline = setTimeout(this.onCancelDeadline, this.cancelDeadlineMs);
    // The deadline alone must not keep OpenCode running at shutdown.
    this.deadline.unref();
  }

  private readonly onCancelDeadline = () => {
    // Stop first: a stopping process is no longer usable, so the next turn starts a new one.
    void this.session.process.stop("Grok Build did not end a cancelled turn").catch(() => {});
    this.finishCancelled();
  };

  private finishCancelled(): void {
    this.finish(mapStopReason("cancelled"), mapUsage({ stopReason: "cancelled" }));
  }

  private onPromptResult(result: AcpPromptResult): void {
    if (this.ended) return;
    this.finish(mapStopReason(result.stopReason), mapUsage(result));
  }

  private onPromptError(error: unknown): void {
    if (this.ended) return;
    // The user stopped this turn: it ends cancelled, never as an error a host could retry.
    if (this.cancelling) {
      this.finishCancelled();
      return;
    }
    const { session } = this;
    if (!session.agent.connection.signal.aborted) {
      // A genuine Grok error response (plan limits included) reaches the consumer as-is; never retried.
      this.finishWithError(error);
      return;
    }
    // The connection closed with the process's stdout, before Node reported the exit,
    // so the real error may not exist yet: onProcessDied reports the process signal's
    // reason when it aborts. If the process does not go down within the bound, report
    // this rejection as-is.
    const timer = setTimeout(() => this.finishWithError(error), PROCESS_EXIT_GRACE_MS);
    session.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  }

  private readonly onProcessDied = () => {
    if (this.cancelling) this.finishCancelled();
    else this.finishWithError(this.session.signal.reason);
  };

  /** Ends the prompt: the reading step, if any, gets the finish part. */
  private finish(finishReason: ReturnType<typeof mapStopReason>, usage: ReturnType<typeof mapUsage>): void {
    if (this.ended) return;
    const step = this.step;
    if (step !== undefined) {
      for (const part of step.mapper.finish()) step.controller.enqueue(part);
      step.controller.enqueue({ type: "finish", finishReason, usage });
      this.detachStep();
      this.endTurn();
      step.controller.close();
      return;
    }
    this.endTurn();
  }

  private finishWithError(error: unknown): void {
    if (this.ended) return;
    const step = this.step;
    if (step !== undefined) {
      for (const part of step.mapper.finish()) step.controller.enqueue(part);
      step.controller.enqueue({ type: "error", error });
      this.detachStep();
      this.endTurn();
      step.controller.close();
      return;
    }
    this.endTurn();
  }

  private detachStep(): void {
    const step = this.step;
    if (step === undefined) return;
    this.step = undefined;
    step.options.abortSignal?.removeEventListener("abort", step.onRequestAborted);
  }

  private endTurn(): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.deadline);
    this.unwatchHeldSignal();
    const { session } = this;
    session.agent.updates.delete(this.onUpdate);
    session.signal.removeEventListener("abort", this.onProcessDied);
    session.agent.bridge?.onCall(undefined);
    // A call still held when the prompt ends has nobody left to answer it.
    this.answerPendingCalls();
    this.backlog = [];
    session.release();
    this.events.ended();
  }

  /**
   * Answers, with an error, both the call emitted to OpenCode and the MCP call still waiting for its ACP
   * `tool_call`; otherwise the bridge's single slot would stay taken for the rest of the process.
   */
  private answerPendingCalls(answer = NO_RESULT_ERROR): void {
    const held = this.held;
    this.held = undefined;
    held?.call.resolve(answer);
    this.matcher.takeWaiting()?.resolve(answer);
  }

  // The connection may already be gone when the process died; a rejected notification is fine.
  private cancelPrompt(): void {
    void this.session.agent.connection.agent.notify("session/cancel", { sessionId: this.session.sessionId }).catch(() => {});
  }
}
