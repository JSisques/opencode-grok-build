/** Base class for errors raised by this plugin, so callers can tell them apart from OpenCode's own. */
export class GrokBuildError extends Error {
  override readonly name: string = "GrokBuildError";
}

/** Invalid plugin configuration. Raised at startup instead of falling back to a guessed value. */
export class ConfigError extends GrokBuildError {
  override readonly name = "ConfigError";
}

/** A feature that a later milestone implements. */
export class NotImplementedError extends GrokBuildError {
  override readonly name = "NotImplementedError";
}
