import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import {
  ConfigError,
  ExecutableNotFoundError,
  ProcessExitedError,
  ProcessStoppedError,
  StartupTimeoutError,
} from "./errors.js";

/**
 * Arguments for Grok Build's ACP agent (ADR 0001, D2). `--always-approve` is never passed (Q14):
 * every permission request must reach the plugin.
 */
export const AGENT_ARGS = ["agent", "--no-leader", "stdio"] as const;

/** How to spawn the agent: the file to run and its arguments. */
export interface Launch {
  readonly file: string;
  readonly args: readonly string[];
  /** Set when `args` is a ready-made `cmd.exe` command line that Node must not quote again. */
  readonly windowsVerbatimArguments?: boolean;
}

type Env = Readonly<Record<string, string | undefined>>;

export interface ResolveLaunchOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: Env;
  readonly isFile?: (candidate: string) => boolean;
}

/**
 * Turns the configured `command` into something `spawn` can run without a shell.
 * On Windows, `spawn` neither applies `PATHEXT` nor runs `.cmd` / `.bat` files, so this
 * searches `PATH` itself and runs batch wrappers (for example npm shims) through `cmd.exe`.
 */
export function resolveLaunch(command: string, options: ResolveLaunchOptions = {}): Launch {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") return { file: command, args: [...AGENT_ARGS] };

  const env = options.env ?? process.env;
  const file = findWindowsExecutable(command, env, options.isFile ?? isFile);
  if (!/\.(cmd|bat)$/i.test(file)) return { file, args: [...AGENT_ARGS] };

  // `cmd.exe` expands `%VAR%` and treats `"` specially even inside quotes; refuse instead of guessing.
  if (/["%]/.test(file)) {
    throw new ConfigError(`Cannot run "${file}" through cmd.exe: the path contains " or %. Point \`command\` at grok.exe.`);
  }
  return {
    file: readEnv(env, "ComSpec") ?? "cmd.exe",
    args: ["/d", "/s", "/c", `""${file}" ${AGENT_ARGS.join(" ")}"`],
    windowsVerbatimArguments: true,
  };
}

function findWindowsExecutable(command: string, env: Env, exists: (candidate: string) => boolean): string {
  const win = path.win32;
  const extensions = (readEnv(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const hasExtension = extensions.some((extension) => command.toLowerCase().endsWith(extension.toLowerCase()));
  const named = (base: string) => (hasExtension ? [base] : extensions.map((extension) => base + extension.toLowerCase()));

  const qualified = command.includes("/") || command.includes("\\");
  const directories = qualified
    ? [""]
    : (readEnv(env, "PATH") ?? "")
        .split(";")
        .map((entry) => entry.replace(/^"(.*)"$/, "$1"))
        .filter(Boolean);

  for (const directory of directories) {
    for (const candidate of named(directory ? win.join(directory, command) : command)) {
      if (exists(candidate)) return candidate;
    }
  }
  throw new ExecutableNotFoundError(
    `Could not find the Grok Build executable "${command}"${qualified ? "" : " on PATH"}. ` +
      "Install Grok Build, or set the `command` plugin option or OPENCODE_GROK_PATH to its full path.",
  );
}

/** Windows environment names are case-insensitive (`Path`, `PATH`). */
function readEnv(env: Env, name: string): string | undefined {
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

function isFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export interface ExitInfo {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

interface GrokProcessOptions {
  readonly command: string;
  readonly idleTimeoutMs: number;
  readonly env?: Env;
  readonly cwd?: string;
  readonly platform: NodeJS.Platform;
}

/** Last part of stderr kept for error messages. */
const STDERR_TAIL = 1_000;
/** How long an exit waits for the rest of stderr before it is reported. */
const STDERR_GRACE_MS = 200;
/** POSIX only: time between SIGTERM and SIGKILL for the process group. */
const KILL_GRACE_MS = 2_000;

/**
 * One running `grok agent stdio`. It stops itself after `idleTimeoutMs` with no lease held.
 * `signal` aborts when the process exits: with `ProcessStoppedError` when the plugin stopped it,
 * otherwise with `ProcessExitedError` (or `ExecutableNotFoundError` when it never started).
 */
export class GrokProcess {
  readonly exited: Promise<ExitInfo>;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly controller = new AbortController();
  private leases = 0;
  private idleTimer: NodeJS.Timeout | undefined;
  private stopReason: string | undefined;
  private stderrTail = "";
  /** Set on the `exit` event, before the stderr grace; `done` is set when `exited` resolves. */
  private exitSeen = false;
  private done = false;

  constructor(
    launch: Launch,
    private readonly options: GrokProcessOptions,
  ) {
    this.child = spawn(launch.file, launch.args, {
      stdio: "pipe",
      env: options.env,
      cwd: options.cwd,
      windowsHide: true,
      windowsVerbatimArguments: launch.windowsVerbatimArguments ?? false,
      // POSIX: own process group, so stopping can signal grok and everything it started.
      detached: options.platform !== "win32",
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL);
    });
    // A write to a dead process fails with EPIPE; the exit itself is what gets reported.
    this.child.stdin.on("error", () => {});
    this.exited = new Promise((resolve) => {
      this.child.on("error", (error) => {
        // Only a failed spawn has no pid; later errors (for example a failed kill) end in "exit".
        if (this.child.pid === undefined) {
          this.exitSeen = true;
          this.finish({ code: null, signal: null }, error, resolve);
        }
      });
      this.child.once("exit", (code, signal) => {
        this.exitSeen = true;
        const stderrEnded = new Promise((settle) => this.child.stderr.once("end", settle));
        void Promise.race([stderrEnded, delay(STDERR_GRACE_MS)]).then(() =>
          this.finish({ code, signal }, undefined, resolve),
        );
      });
    });
  }

  /** False once a stop has begun or the process has exited: such a process must not get new turns. */
  get usable(): boolean {
    return !this.exitSeen && this.stopReason === undefined;
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  /** The agent's stdin, where the ACP client writes. */
  get stdin(): Writable {
    return this.child.stdin;
  }

  /** The agent's stdout, where the ACP client reads. */
  get stdout(): Readable {
    return this.child.stdout;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /**
   * Marks the process as working until the returned function runs. A turn holds a lease, and so does
   * a held tool call or permission prompt, so waiting on OpenCode never counts as idle.
   */
  lease(): () => void {
    this.leases += 1;
    this.clearIdle();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.leases -= 1;
      if (this.leases === 0) this.scheduleIdle();
    };
  }

  /** Stops the process and everything it started. Resolves when it has exited. */
  stop(reason: string): Promise<ExitInfo> {
    if (!this.done && this.stopReason === undefined) {
      this.stopReason = reason;
      this.clearIdle();
      this.killTree();
    }
    return this.exited;
  }

  private scheduleIdle(): void {
    if (this.done || this.stopReason !== undefined) return;
    this.clearIdle();
    this.idleTimer = setTimeout(() => void this.stop("idle"), this.options.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private clearIdle(): void {
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private killTree(): void {
    const pid = this.child.pid;
    if (pid === undefined) return;
    if (this.options.platform === "win32") {
      // `/T` also ends the children; with a .cmd wrapper, `pid` is cmd.exe and grok is its child.
      const systemRoot = readEnv(process.env, "SystemRoot");
      const taskkillPath = systemRoot ? path.win32.join(systemRoot, "System32", "taskkill.exe") : "taskkill";
      const taskkill = spawn(taskkillPath, ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      taskkill.once("error", () => this.child.kill());
      return;
    }
    signalGroup(pid, "SIGTERM", this.child);
    // Also after grok has exited: a child that ignores SIGTERM is still in the group.
    setTimeout(() => signalGroup(pid, "SIGKILL", this.exitSeen ? undefined : this.child), KILL_GRACE_MS).unref();
  }

  private finish(info: ExitInfo, spawnError: Error | undefined, resolve: (info: ExitInfo) => void): void {
    if (this.done) return;
    this.done = true;
    this.clearIdle();
    this.controller.abort(this.exitError(info, spawnError));
    resolve(info);
  }

  private exitError(info: ExitInfo, spawnError: Error | undefined): Error {
    if (spawnError !== undefined) {
      return new ExecutableNotFoundError(
        `Could not start Grok Build (command: "${this.options.command}"): ${spawnError.message}`,
      );
    }
    if (this.stopReason !== undefined) return new ProcessStoppedError(`Grok Build was stopped: ${this.stopReason}`);
    const status = info.code !== null ? `exit code ${info.code}` : `signal ${info.signal ?? "unknown"}`;
    const stderr = this.stderrTail.trim();
    return new ProcessExitedError(`Grok Build exited unexpectedly (${status})${stderr ? `: ${stderr}` : ""}`);
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals, child: ChildProcessWithoutNullStreams | undefined): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is gone (ESRCH) or not ours; fall back to the direct child while it runs.
    child?.kill(signal);
  }
}

// Kept referenced on purpose: `exited` must resolve even when nothing else keeps the event loop alive.
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface SessionProcessesOptions<T> {
  readonly command: string;
  readonly idleTimeoutMs: number;
  readonly startupTimeoutMs: number;
  /** Brings a new process to a usable state (ACP `initialize`); bounded by `startupTimeoutMs`. */
  readonly ready: (process: GrokProcess) => Promise<T>;
  /** Overrides executable resolution (tests). */
  readonly launch?: () => Launch;
  readonly env?: Env;
  readonly cwd?: string;
  readonly platform?: NodeJS.Platform;
}

/** A turn's hold on its session's process. Call `release` when the turn, tool wait or prompt ends. */
export interface Lease<T> {
  readonly process: GrokProcess;
  readonly value: T;
  /** Aborts if the process exits; `signal.reason` is the error to report to the turn. */
  readonly signal: AbortSignal;
  release(): void;
}

interface Entry<T> {
  readonly process: GrokProcess;
  ready: Promise<T>;
}

/** One `grok agent stdio` per OpenCode session (ADR 0001, D2): started on first use, then reused. */
export class SessionProcesses<T> {
  private readonly entries = new Map<string, Entry<T>>();

  constructor(private readonly options: SessionProcessesOptions<T>) {}

  has(sessionID: string): boolean {
    return this.entries.has(sessionID);
  }

  /** Starts the session's process if needed and leases it for one turn. */
  async acquire(sessionID: string): Promise<Lease<T>> {
    const entry = this.usableEntry(sessionID) ?? this.start(sessionID);
    const value = await entry.ready;
    const { process } = entry;
    // It stopped or crashed between `ready` and now: report it instead of leasing a dying process.
    if (!process.usable) {
      await process.exited;
      throw process.signal.reason;
    }
    return { process, value, signal: process.signal, release: process.lease() };
  }

  /** The session's entry, unless its process is stopping or has exited (then a new one is needed). */
  private usableEntry(sessionID: string): Entry<T> | undefined {
    const entry = this.entries.get(sessionID);
    if (entry === undefined || entry.process.usable) return entry;
    this.entries.delete(sessionID);
    return undefined;
  }

  /** Stops a session's process at once (session deleted). */
  async stop(sessionID: string, reason = "session deleted"): Promise<void> {
    const entry = this.entries.get(sessionID);
    if (entry === undefined) return;
    this.entries.delete(sessionID);
    await entry.process.stop(reason);
  }

  async stopAll(reason = "plugin unloaded"): Promise<void> {
    await Promise.all([...this.entries.keys()].map((sessionID) => this.stop(sessionID, reason)));
  }

  private start(sessionID: string): Entry<T> {
    const platform = this.options.platform ?? process.platform;
    const launch =
      this.options.launch?.() ?? resolveLaunch(this.options.command, { platform, env: this.options.env ?? process.env });
    const grok = new GrokProcess(launch, {
      command: this.options.command,
      idleTimeoutMs: this.options.idleTimeoutMs,
      env: this.options.env,
      cwd: this.options.cwd,
      platform,
    });
    const entry: Entry<T> = { process: grok, ready: Promise.resolve() as Promise<T> };
    const forget = () => {
      if (this.entries.get(sessionID) === entry) this.entries.delete(sessionID);
    };
    entry.ready = this.startup(grok).catch((error: unknown) => {
      forget();
      throw error;
    });
    void grok.exited.then(forget);
    this.entries.set(sessionID, entry);
    return entry;
  }

  private async startup(grok: GrokProcess): Promise<T> {
    const ms = this.options.startupTimeoutMs;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new StartupTimeoutError(
              `Grok Build did not start within ${ms} ms (command: "${this.options.command}"). ` +
                "Check that `grok agent stdio` runs in a terminal and that you are signed in with `grok login`.",
            ),
          ),
        ms,
      );
    });
    const exited = grok.exited.then((): never => {
      throw grok.signal.reason;
    });
    // Wrapped so that a synchronous throw from `ready` is handled like a rejection.
    const ready = Promise.resolve().then(() => this.options.ready(grok));
    // The losers of the race may settle later; they must not surface as unhandled rejections.
    exited.catch(() => {});
    ready.catch(() => {});
    try {
      return await Promise.race([ready, timeout, exited]);
    } catch (error) {
      await grok.stop("startup failed");
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Minimal slice of OpenCode's event domain used to follow session deletion. */
export interface SessionDeletedEvents {
  subscribe(options: {
    readonly types: ReadonlyArray<"session.deleted">;
    readonly signal: AbortSignal;
  }): AsyncIterable<{ readonly data: { readonly sessionID: string } }>;
}

/** Stops a session's process as soon as OpenCode deletes the session, until `signal` aborts. */
export async function stopDeletedSessions(
  events: SessionDeletedEvents,
  processes: Pick<SessionProcesses<unknown>, "stop">,
  signal: AbortSignal,
): Promise<void> {
  try {
    for await (const event of events.subscribe({ types: ["session.deleted"], signal })) {
      void processes.stop(event.data.sessionID);
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}
