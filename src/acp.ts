import { createRequire } from "node:module";
import { Readable, Writable } from "node:stream";
import {
  type ClientConnection,
  client,
  type InitializeResponse,
  type McpServer,
  type NewSessionRequest,
  ndJsonStream,
  PROTOCOL_VERSION,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionNotification,
} from "@agentclientprotocol/sdk";
import type { GrokProcess, SessionProcesses } from "./process.js";
import type { ToolBridge } from "./tool-bridge.js";

const CLIENT_NAME = "opencode-grok-build";
// `src/` and `dist/` both sit one level below the package root.
const { version: CLIENT_VERSION } = createRequire(import.meta.url)("../package.json") as { version: string };

/**
 * Inline Grok Build agent profile (ADR 0001, D3 and D5): only the OpenCode bridge tools stay, and Grok does not
 * load `AGENTS.md` a second time. `yoloMode` and `autoMode` are never sent (Q14).
 */
export const AGENT_PROFILE = {
  name: "opencode",
  description: "Runs inside OpenCode; uses only the OpenCode tools.",
  tools: ["mcp__opencode__*"],
  agentsMd: false,
} as const;

/** Grok Build's config option IDs for the model and the reasoning effort (spike step 1). */
const MODEL_OPTION = "model";
const EFFORT_OPTION = "reasoning_effort";

type ConfigValues = Map<string, string | boolean>;

interface OpenedSession {
  readonly sessionId: string;
  /** Current value of each config option, as last reported by Grok Build. */
  readonly config: ConfigValues;
}

/** An ACP connection to one `grok agent stdio` process, after `initialize`. */
export interface AcpAgent {
  readonly connection: ClientConnection;
  readonly info: InitializeResponse;
  /** Receives every `session/update` of this process. A turn subscribes after `open`. */
  readonly updates: Set<(notification: SessionNotification) => void>;
  /** The Grok session opened on this process; one per process, like the OpenCode session it serves. */
  session?: Promise<OpenedSession>;
  /** This process's tool bridge (issue #7), passed first in `session/new` `mcpServers`; closed when the process exits. */
  readonly bridge?: ToolBridge;
}

/** Grok Build's model list notification (spike step 1: the `_x.ai/` prefix, params are a `modelState`). */
const MODELS_UPDATE = "_x.ai/models/update";

export interface ConnectOptions {
  /** Receives Grok Build's `modelState`: from `initialize` `_meta.modelState` and each `_x.ai/models/update`. */
  readonly onModels?: (modelState: unknown) => void;
  /** Starts the process's tool bridge (issue #7); without it, no bridge is offered to Grok. */
  readonly startBridge?: () => Promise<ToolBridge>;
}

/**
 * Connects to a started `grok` process through the ACP SDK and runs `initialize`. The tool bridge, when
 * configured, lives exactly as long as the process: a new process gets a new bridge and a new secret.
 */
export async function connectAgent(grok: GrokProcess, options: ConnectOptions = {}): Promise<AcpAgent> {
  const bridge = await options.startBridge?.();
  try {
    return await initializeAgent(grok, options, bridge);
  } catch (error) {
    await bridge?.close();
    throw error;
  }
}

async function initializeAgent(grok: GrokProcess, options: ConnectOptions, bridge: ToolBridge | undefined): Promise<AcpAgent> {
  if (bridge !== undefined) {
    const closeBridge = () => void bridge.close();
    if (grok.signal.aborted) closeBridge();
    else grok.signal.addEventListener("abort", closeBridge, { once: true });
  }
  const updates = new Set<(notification: SessionNotification) => void>();
  const app = client({ name: CLIENT_NAME })
    .onNotification("session/update", ({ params }) => {
      for (const listener of updates) listener(params);
    })
    // Replaced by the tool-bridge policy (issue #8); until then nothing is approved.
    .onRequest("session/request_permission", ({ params }) => deny(params))
    .onNotification(MODELS_UPDATE, { parse: (params: unknown) => params }, ({ params }) => options.onModels?.(params))
    // Grok's other `_x.ai/*` notifications (settings, announcements, MCP status) are not used.
    .onNotification("*", () => {});
  const connection = app.connect(
    ndJsonStream(Writable.toWeb(grok.stdin) as WritableStream<Uint8Array>, Readable.toWeb(grok.stdout) as ReadableStream<Uint8Array>),
  );
  const close = () => connection.close(grok.signal.reason);
  if (grok.signal.aborted) close();
  else grok.signal.addEventListener("abort", close, { once: true });

  const info = await connection.agent.request("initialize", {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: {},
    clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION },
  });
  const modelState = info._meta?.modelState;
  if (modelState !== undefined) options.onModels?.(modelState);
  return { connection, info, updates, ...(bridge === undefined ? {} : { bridge }) };
}

function deny(request: RequestPermissionRequest): RequestPermissionResponse {
  const reject = request.options.find((option) => option.kind === "reject_once");
  return { outcome: reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" } };
}

export interface OpenOptions {
  /** Absolute working directory of the OpenCode session. */
  readonly cwd: string;
  /** Grok Build model ID; left as is when undefined. */
  readonly model?: string;
  /** The variant's `reasoningEffort`; left as is when undefined. */
  readonly effort?: string;
  /** MCP servers passed after the process's tool bridge. */
  readonly mcpServers?: readonly McpServer[];
}

/** A turn's Grok session. Call `release` when the turn, tool wait or prompt ends. */
export interface TurnSession {
  readonly sessionId: string;
  readonly agent: AcpAgent;
  readonly process: GrokProcess;
  /** Aborts if the process exits; `signal.reason` is the error to report to the turn. */
  readonly signal: AbortSignal;
  release(): void;
}

/** Receives one line per session event. It only ever gets session IDs, never prompts, payloads or credentials. */
export type SessionLog = (message: string) => void;

/**
 * One Grok session per OpenCode session (ADR 0001, D2, D5): `session/new` on first use, reused by later turns,
 * and resumed with `session/load` when the session's `grok` process was restarted.
 */
export class AcpSessions {
  /** OpenCode session ID → Grok session ID, kept across process restarts. */
  private readonly known = new Map<string, string>();

  constructor(
    private readonly processes: SessionProcesses<AcpAgent>,
    private readonly log: SessionLog = () => {},
  ) {}

  /** Leases the session's process, opens or resumes its Grok session, and applies the model and effort. */
  async open(sessionID: string, options: OpenOptions): Promise<TurnSession> {
    const lease = await this.processes.acquire(sessionID);
    try {
      const agent = lease.value;
      if (agent.session === undefined) {
        const opening = this.attach(sessionID, agent, options);
        agent.session = opening;
        // A failed open is retried by the next turn instead of being cached.
        opening.catch(() => {
          if (agent.session === opening) agent.session = undefined;
        });
      }
      const session = await agent.session;
      await applyConfig(agent, session, options);
      return { sessionId: session.sessionId, agent, process: lease.process, signal: lease.signal, release: lease.release };
    } catch (error) {
      lease.release();
      throw error;
    }
  }

  /** Forgets the session and stops its process (session deleted). */
  async stop(sessionID: string, reason?: string): Promise<void> {
    this.known.delete(sessionID);
    await this.processes.stop(sessionID, reason);
  }

  private async attach(sessionID: string, agent: AcpAgent, options: OpenOptions): Promise<OpenedSession> {
    const request: NewSessionRequest = {
      cwd: options.cwd,
      mcpServers: [...(agent.bridge === undefined ? [] : [agent.bridge.mcpServer]), ...(options.mcpServers ?? [])],
      _meta: { agentProfile: AGENT_PROFILE },
    };
    const previous = this.known.get(sessionID);
    if (previous !== undefined && agent.info.agentCapabilities?.loadSession === true) {
      try {
        const loaded = await agent.connection.agent.request("session/load", { ...request, sessionId: previous });
        this.log(`resumed Grok session ${previous} for OpenCode session ${sessionID}`);
        return { sessionId: previous, config: configValues(loaded.configOptions) };
      } catch (error) {
        if (agent.connection.signal.aborted) throw error;
        this.log(`could not resume Grok session ${previous} for OpenCode session ${sessionID}; opening a new one`);
      }
    }
    const created = await agent.connection.agent.request("session/new", request);
    this.known.set(sessionID, created.sessionId);
    this.log(`opened Grok session ${created.sessionId} for OpenCode session ${sessionID}`);
    return { sessionId: created.sessionId, config: configValues(created.configOptions) };
  }
}

async function applyConfig(agent: AcpAgent, session: OpenedSession, options: OpenOptions): Promise<void> {
  const wanted: Array<[string, string | undefined]> = [
    [MODEL_OPTION, options.model],
    [EFFORT_OPTION, options.effort],
  ];
  for (const [configId, value] of wanted) {
    if (value === undefined || session.config.get(configId) === value) continue;
    const response = await agent.connection.agent.request("session/set_config_option", {
      sessionId: session.sessionId,
      configId,
      value,
    });
    // The response lists every option, so it also reflects changes the agent made to the others.
    session.config.clear();
    for (const [id, current] of configValues(response.configOptions)) session.config.set(id, current);
    if (!session.config.has(configId)) session.config.set(configId, value);
  }
}

function configValues(options: readonly SessionConfigOption[] | null | undefined): ConfigValues {
  return new Map((options ?? []).map((option) => [option.id, option.currentValue]));
}
