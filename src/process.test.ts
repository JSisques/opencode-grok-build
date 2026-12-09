import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  ExecutableNotFoundError,
  ProcessExitedError,
  ProcessStoppedError,
  StartupTimeoutError,
} from "./errors.js";
import {
  AGENT_ARGS,
  type GrokProcess,
  type Launch,
  resolveLaunch,
  SessionProcesses,
  stopDeletedSessions,
} from "./process.js";

const FAKE_GROK = fileURLToPath(new URL("./testing/fake-grok.mjs", import.meta.url));

interface Hello {
  args: string[];
  pid: number;
  grandchild?: number;
}

/** Stand-in for ACP `initialize`: the first stdout line of the fake grok. */
function readHello(proc: GrokProcess): Promise<Hello> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      const end = buffer.indexOf("\n");
      if (end >= 0) resolve(JSON.parse(buffer.slice(0, end)) as Hello);
    });
    proc.stdout.on("error", reject);
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const managers: Array<SessionProcesses<unknown>> = [];

function manager(options: { mode?: string; idleTimeoutMs?: number; startupTimeoutMs?: number; launch?: Launch } = {}) {
  const env = { ...process.env, FAKE_GROK_MODE: options.mode ?? "" };
  const processes = new SessionProcesses<Hello>({
    command: "grok",
    idleTimeoutMs: options.idleTimeoutMs ?? 60_000,
    startupTimeoutMs: options.startupTimeoutMs ?? 10_000,
    ready: readHello,
    launch: () => options.launch ?? { file: process.execPath, args: [FAKE_GROK, ...AGENT_ARGS] },
    env,
  });
  managers.push(processes as SessionProcesses<unknown>);
  return processes;
}

afterEach(async () => {
  await Promise.all(managers.splice(0).map((processes) => processes.stopAll()));
});

describe("SessionProcesses", () => {
  it("starts grok agent stdio on the first turn and reuses it for later turns", async () => {
    const processes = manager();

    const first = await processes.acquire("ses_1");
    first.release();
    const second = await processes.acquire("ses_1");
    second.release();

    expect(second.process.pid).toBe(first.process.pid);
    expect(first.value.args).toEqual(["agent", "--no-leader", "stdio"]);
    expect(first.value.args).not.toContain("--always-approve");
  });

  it("starts one process per session, even for concurrent first turns", async () => {
    const processes = manager();

    const [a, b, other] = await Promise.all([
      processes.acquire("ses_1"),
      processes.acquire("ses_1"),
      processes.acquire("ses_2"),
    ]);

    expect(b.process.pid).toBe(a.process.pid);
    expect(other.process.pid).not.toBe(a.process.pid);
  });

  it("fails with a clear error after startupTimeoutMs and kills the process", async () => {
    const processes = manager({ mode: "silent", startupTimeoutMs: 300 });

    const error = await processes.acquire("ses_1").catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(StartupTimeoutError);
    expect((error as Error).message).toBe(
      'Grok Build did not start within 300 ms (command: "grok"). Check that `grok agent stdio` runs in a terminal and that you are signed in with `grok login`.',
    );
    expect(processes.has("ses_1")).toBe(false);
  });

  it("stops the process after idleTimeoutMs without work and starts a fresh one next turn", async () => {
    const processes = manager({ idleTimeoutMs: 150 });

    const first = await processes.acquire("ses_1");
    first.release();
    await waitFor(() => first.signal.aborted);
    expect(first.signal.reason).toBeInstanceOf(ProcessStoppedError);
    expect(alive(first.value.pid)).toBe(false);

    const second = await processes.acquire("ses_1");
    expect(second.process.pid).not.toBe(first.process.pid);
  });

  it("does not count time held by a lease (a tool or permission wait) as idle", async () => {
    const processes = manager({ idleTimeoutMs: 150 });

    const turn = await processes.acquire("ses_1");
    await sleep(500);
    expect(alive(turn.value.pid)).toBe(true);

    turn.release();
    turn.release(); // releasing twice is harmless
    await waitFor(() => !alive(turn.value.pid));
  });

  it("stops a deleted session's process at once, including its child processes", async () => {
    const processes = manager({ mode: "grandchild" });

    const turn = await processes.acquire("ses_1");
    const grandchild = turn.value.grandchild!;
    expect(alive(grandchild)).toBe(true);

    await processes.stop("ses_1");

    expect(alive(turn.value.pid)).toBe(false);
    await waitFor(() => !alive(grandchild));
    expect(turn.signal.reason).toBeInstanceOf(ProcessStoppedError);
    expect(processes.has("ses_1")).toBe(false);
  });

  it("reports an unexpected exit to the running turn and starts a fresh process next turn", async () => {
    const processes = manager({ mode: "crash" });

    const turn = await processes.acquire("ses_1");
    await waitFor(() => turn.signal.aborted);

    expect(turn.signal.reason).toBeInstanceOf(ProcessExitedError);
    expect((turn.signal.reason as Error).message).toBe(
      "Grok Build exited unexpectedly (exit code 3): fatal: boom",
    );
    const next = await processes.acquire("ses_1");
    expect(next.process.pid).not.toBe(turn.process.pid);
  });

  it("reports a missing executable as a clear error", async () => {
    const processes = manager({ launch: { file: path.join(tmpdir(), "no-such-grok-xyz"), args: [...AGENT_ARGS] } });

    const error = await processes.acquire("ses_1").catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ExecutableNotFoundError);
    expect((error as Error).message).toContain('Could not start Grok Build (command: "grok")');
  });

  it.runIf(process.platform === "win32")("starts a .cmd wrapper on Windows", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "fake grok "));
    try {
      writeFileSync(path.join(dir, "grok.cmd"), `@"${process.execPath}" "${FAKE_GROK}" %*\r\n`);
      const env = { ...process.env, PATH: `${dir};${process.env.PATH ?? ""}` };
      const processes = manager({ launch: resolveLaunch("grok", { platform: "win32", env }) });

      const turn = await processes.acquire("ses_1");

      expect(turn.value.args).toEqual(["agent", "--no-leader", "stdio"]);
      await processes.stop("ses_1");
      // `turn.process` is cmd.exe; the fake grok is its child and must die with it.
      await waitFor(() => !alive(turn.value.pid));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("stopDeletedSessions", () => {
  it("stops the process of every session OpenCode deletes until the signal aborts", async () => {
    const controller = new AbortController();
    const stopped: string[] = [];
    let subscribed: unknown;
    const events = {
      async *subscribe(options: { types: ReadonlyArray<"session.deleted">; signal: AbortSignal }) {
        subscribed = options.types;
        yield { data: { sessionID: "ses_1" } };
        yield { data: { sessionID: "ses_2" } };
        controller.abort();
        throw new Error("aborted");
      },
    };

    await stopDeletedSessions(events, { stop: async (id: string) => void stopped.push(id) }, controller.signal);

    expect(subscribed).toEqual(["session.deleted"]);
    expect(stopped).toEqual(["ses_1", "ses_2"]);
  });
});

describe("resolveLaunch", () => {
  const files = (...paths: string[]) => (candidate: string) => paths.includes(candidate);

  it("passes the command through on Linux and macOS", () => {
    expect(resolveLaunch("grok", { platform: "linux", env: {} })).toEqual({
      file: "grok",
      args: ["agent", "--no-leader", "stdio"],
    });
  });

  it("finds grok.exe on PATH on Windows", () => {
    const launch = resolveLaunch("grok", {
      platform: "win32",
      env: { Path: "C:\\a;C:\\b", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      isFile: files("C:\\b\\grok.exe"),
    });
    expect(launch).toEqual({ file: "C:\\b\\grok.exe", args: ["agent", "--no-leader", "stdio"] });
  });

  it("runs a .cmd on PATH through cmd.exe on Windows", () => {
    const launch = resolveLaunch("grok", {
      platform: "win32",
      env: { PATH: "C:\\npm bin", ComSpec: "C:\\Windows\\system32\\cmd.exe" },
      isFile: files("C:\\npm bin\\grok.cmd"),
    });
    expect(launch).toEqual({
      file: "C:\\Windows\\system32\\cmd.exe",
      args: ["/d", "/s", "/c", '""C:\\npm bin\\grok.cmd" agent --no-leader stdio"'],
      windowsVerbatimArguments: true,
    });
  });

  it("adds the extension to an absolute path without one on Windows", () => {
    const launch = resolveLaunch("C:\\tools\\grok", {
      platform: "win32",
      env: {},
      isFile: files("C:\\tools\\grok.exe"),
    });
    expect(launch.file).toBe("C:\\tools\\grok.exe");
  });

  it("reports a command missing from PATH on Windows", () => {
    expect(() => resolveLaunch("grok", { platform: "win32", env: { PATH: "C:\\a" }, isFile: files() })).toThrow(
      new ExecutableNotFoundError(
        'Could not find the Grok Build executable "grok" on PATH. Install Grok Build, or set the `command` plugin option or OPENCODE_GROK_PATH to its full path.',
      ),
    );
  });
});
