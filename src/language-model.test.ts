import type { LanguageModelV3CallOptions, LanguageModelV3StreamResult } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { NotImplementedError } from "./errors.js";
import { GrokBuildLanguageModel, type StepRunner, unavailableRunner } from "./language-model.js";

const options = { prompt: [] } as unknown as LanguageModelV3CallOptions;

describe("GrokBuildLanguageModel", () => {
  it("identifies itself as an AI SDK v3 model of the grok-build provider", () => {
    const model = new GrokBuildLanguageModel("grok-4.7", unavailableRunner);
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
    const model = new GrokBuildLanguageModel("grok-4.7", unavailableRunner);
    await expect(model.doGenerate(options)).rejects.toBeInstanceOf(NotImplementedError);
  });

  it("rejects streaming while no session runner is available", async () => {
    await expect(unavailableRunner.stream("grok-4.7", options)).rejects.toBeInstanceOf(NotImplementedError);
  });
});
