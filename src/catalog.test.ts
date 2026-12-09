import { describe, expect, it } from "vitest";
import { parseCatalog, parseModelState } from "./catalog.js";

// Shape observed from `grok agent stdio` 1.0.106 (ADR 0001, spike step 1).
const modelState = {
  currentModelId: "grok-4.7",
  availableModels: [
    {
      modelId: "grok-4.7",
      name: "Grok 4.7",
      description: "SpaceXAI's latest frontier model",
      _meta: {
        totalContextTokens: 256000,
        supportsReasoningEffort: true,
        reasoningEffort: "high",
        reasoningEfforts: [
          { id: "xhigh", value: "xhigh", label: "Extra High" },
          { id: "high", value: "high", label: "High", default: true },
          { id: "medium", value: "medium", label: "Medium" },
          { id: "low", value: "low", label: "Low" },
        ],
        contextWindows: [256000, 500000],
      },
    },
  ],
};

describe("parseModelState", () => {
  it("maps Grok Build's advertised models to catalog entries", () => {
    expect(parseModelState(modelState)).toEqual([
      { id: "grok-4.7", name: "Grok 4.7", efforts: ["xhigh", "high", "medium", "low"], contextWindow: 256000 },
    ]);
  });

  it("drops efforts when the model does not support reasoning effort", () => {
    const state = {
      availableModels: [{ modelId: "plain", name: "Plain", _meta: { supportsReasoningEffort: false, reasoningEfforts: ["low"] } }],
    };
    expect(parseModelState(state)).toEqual([{ id: "plain", name: "Plain", efforts: [] }]);
  });

  it("accepts efforts as plain strings and falls back to the id for a missing name", () => {
    const state = { availableModels: [{ modelId: "m", _meta: { supportsReasoningEffort: true, reasoningEfforts: ["low", "high"] } }] };
    expect(parseModelState(state)).toEqual([{ id: "m", name: "m", efforts: ["low", "high"] }]);
  });

  it("skips malformed entries and tolerates a malformed state", () => {
    expect(parseModelState({ availableModels: [null, { name: "no id" }, { modelId: 7 }] })).toEqual([]);
    expect(parseModelState(undefined)).toEqual([]);
    expect(parseModelState("nope")).toEqual([]);
  });
});

describe("parseCatalog", () => {
  it("round-trips a stored catalog and rejects anything else", () => {
    const catalog = { models: [{ id: "grok-4.7", name: "Grok 4.7", efforts: ["low"], contextWindow: 256000 }] };
    expect(parseCatalog(catalog)).toEqual(catalog);
    expect(parseCatalog(undefined)).toEqual({ models: [] });
    expect(parseCatalog({ models: [{ id: 1 }] })).toEqual({ models: [] });
  });
});
