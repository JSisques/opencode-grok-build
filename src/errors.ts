/** Base class for errors raised by this plugin, so callers can tell them apart from OpenCode's own. */
export class GrokBuildError extends Error {
  override readonly name: string = "GrokBuildError";
}

/** Invalid plugin configuration. Raised at startup instead of falling back to a guessed value. */
export class ConfigError extends GrokBuildError {
  override readonly name = "ConfigError";
}

/** The configured `grok` executable could not be found or started. */
export class ExecutableNotFoundError extends GrokBuildError {
  override readonly name = "ExecutableNotFoundError";
}

/** `grok agent stdio` did not become ready within `startupTimeoutMs`. */
export class StartupTimeoutError extends GrokBuildError {
  override readonly name = "StartupTimeoutError";
}

/** The `grok` process exited without the plugin asking it to. */
export class ProcessExitedError extends GrokBuildError {
  override readonly name = "ProcessExitedError";
}

/** The plugin stopped the `grok` process (idle, session deleted or plugin unloaded). */
export class ProcessStoppedError extends GrokBuildError {
  override readonly name = "ProcessStoppedError";
}

/** A feature that a later milestone implements. */
export class NotImplementedError extends GrokBuildError {
  override readonly name = "NotImplementedError";
}
