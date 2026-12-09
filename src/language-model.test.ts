import type { LanguageModelV3CallOptions, LanguageModelV3StreamResult } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { NotImplementedError } from "./errors.js";
import { GrokBuildLanguageModel, type StepRunner } from "./language-model.js";

const options = { prompt: [] } as unknown as LanguageModelV3CallOptions;

/** A runner that never streams; these tests inspect the model wrapper or the non-streaming path only. */
const unusedRunner: StepRunner = {
  async stream() {
    throw new Error("streaming is not exercised by this test");
  },
};

describe("GrokBuildLanguageModel", () => {
  it("identifies itself as an AI SDK v3 model of the grok-build provider", () => {
    const model = new GrokBuildLanguageModel("grok-4.7", unusedRunner);
    expect(model.specificationVersion).toBe("v3");
    expect(model.provider).toBe("grok-build");
    expect(model.modelId).toBe("grok-4.7");
    expect(model.supportedUrls).toEqual({});
  });

  it("delegates streaming to the runner with its model id and the call options", async () => {
    const result = { stream: new ReadableStream() } as LanguageModelV3StreamResult;
    const calls: Array<[string, LanguageModelV3CallOptions]> = [];
    const runner: StepRunner = {
      async stream(modelId, callOptions) {
        calls.push([modelId, callOptions]);
        return result;
      },
    };

    await expect(new GrokBuildLanguageModel("grok-4.7", runner).doStream(options)).resolves.toBe(result);
    expect(calls).toEqual([["grok-4.7", options]]);
  });

  it("rejects non-streaming generation as not implemented", async () => {
    const model = new GrokBuildLanguageModel("grok-4.7", unusedRunner);
    await expect(model.doGenerate(options)).rejects.toBeInstanceOf(NotImplementedError);
  });

  it("rejects streaming with the same error object the runner rejects with", async () => {
    const failure = new Error("You've reached your plan's usage limit.");
    const runner: StepRunner = {
      async stream() {
        throw failure;
      },
    };
    await expect(new GrokBuildLanguageModel("grok-4.7", runner).doStream(options)).rejects.toBe(failure);
  });
});