import { describe, expect, it } from "vitest";
import { PROVIDER_ID, providerInfo, toModel } from "./provider.js";

describe("provider definition", () => {
  it("registers Grok Build as an AI SDK provider named grok-build", () => {
    expect(PROVIDER_ID).toBe("grok-build");
    expect(providerInfo()).toEqual({
      id: "grok-build",
      name: "Grok Build",
      activation: "auto",
      package: "aisdk:opencode-grok-build",
    });
  });

  it("turns a catalog entry into an OpenCode model with one variant per effort", () => {
    const model = toModel({ id: "grok-4.7", name: "Grok 4.7", efforts: ["high", "low"], contextWindow: 256000 });
    expect(model.id).toBe("grok-4.7");
    expect(model.providerID).toBe("grok-build");
    expect(model.name).toBe("Grok 4.7");
    expect(model.limit).toEqual({ context: 256000, output: 0 });
    expect(model.capabilities).toEqual({ tools: true, input: ["text", "image"], output: ["text"] });
    expect(model.variants).toEqual([
      { id: "high", settings: { reasoningEffort: "high" } },
      { id: "low", settings: { reasoningEffort: "low" } },
    ]);
    // Usage is covered by the user's plan, so no per-token cost is shown.
    expect(model.cost).toEqual([]);
  });

  it("keeps OpenCode's default context when Grok Build does not report one", () => {
    const model = toModel({ id: "m", name: "M", efforts: [] });
    expect(model.limit.context).toBeGreaterThan(0);
    expect(model.limit.output).toBe(0);
  });
});
