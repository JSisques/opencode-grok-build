import { describe, expect, it } from "vitest";
import { ConfigError } from "./errors.js";
import { DEFAULT_CONFIG, resolveConfig } from "./config.js";

describe("resolveConfig", () => {
  it("uses safe defaults when nothing is configured", () => {
    expect(resolveConfig({}, {})).toEqual(DEFAULT_CONFIG);
    expect(DEFAULT_CONFIG.command).toBe("grok");
  });

  it("takes the executable from OPENCODE_GROK_PATH", () => {
    expect(resolveConfig({}, { OPENCODE_GROK_PATH: "C:\\tools\\grok.exe" }).command).toBe("C:\\tools\\grok.exe");
  });

  it("lets plugin options override the environment", () => {
    const config = resolveConfig(
      { command: "/opt/grok", idleTimeoutMs: 1000, startupTimeoutMs: 2000 },
      { OPENCODE_GROK_PATH: "/usr/bin/grok" },
    );
    expect(config).toEqual({ command: "/opt/grok", idleTimeoutMs: 1000, startupTimeoutMs: 2000 });
  });

  it("rejects invalid values instead of guessing", () => {
    expect(() => resolveConfig({ command: "" }, {})).toThrow(ConfigError);
    expect(() => resolveConfig({ command: 42 }, {})).toThrow(ConfigError);
    expect(() => resolveConfig({ idleTimeoutMs: -1 }, {})).toThrow(ConfigError);
    expect(() => resolveConfig({ startupTimeoutMs: "fast" }, {})).toThrow(ConfigError);
  });
});
