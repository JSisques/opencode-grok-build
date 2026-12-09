import { ConfigError } from "./errors.js";

export interface GrokBuildConfig {
  /** Executable used to start Grok Build: a name on PATH or an absolute path. */
  readonly command: string;
  /** A session's `grok` process stops after this long without work. */
  readonly idleTimeoutMs: number;
  /** Maximum time for `grok agent stdio` to start and answer ACP `initialize`. */
  readonly startupTimeoutMs: number;
}

export const DEFAULT_CONFIG: GrokBuildConfig = {
  command: "grok",
  idleTimeoutMs: 5 * 60_000,
  startupTimeoutMs: 30_000,
};

/** Environment variable that selects another `grok` executable, like `OPENCODE_CLAUDE_PATH` for Claude Agent. */
export const COMMAND_ENV = "OPENCODE_GROK_PATH";

/**
 * Plugin options win over the environment, which wins over the defaults.
 * Invalid values throw `ConfigError`: the plugin never runs with a guessed setting.
 */
export function resolveConfig(
  options: Readonly<Record<string, unknown>>,
  env: Readonly<Record<string, string | undefined>>,
): GrokBuildConfig {
  return {
    command: text(options.command, "command") ?? text(env[COMMAND_ENV], COMMAND_ENV) ?? DEFAULT_CONFIG.command,
    idleTimeoutMs: duration(options.idleTimeoutMs, "idleTimeoutMs") ?? DEFAULT_CONFIG.idleTimeoutMs,
    startupTimeoutMs: duration(options.startupTimeoutMs, "startupTimeoutMs") ?? DEFAULT_CONFIG.startupTimeoutMs,
  };
}

function text(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new ConfigError(`${name} must be a non-empty string`);
  }
  return value;
}

function duration(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new ConfigError(`${name} must be a positive number of milliseconds`);
  }
  return value;
}
