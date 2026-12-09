import { describe, expect, it } from "vitest";
import plugin from "./index.js";

describe("plugin entry", () => {
  it("default-exports an OpenCode plugin named after the package", () => {
    expect(plugin.id).toBe("opencode-grok-build");
    expect(typeof plugin.setup).toBe("function");
  });
});
