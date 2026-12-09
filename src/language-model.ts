import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3GenerateResult,
  LanguageModelV3StreamResult,
} from "@ai-sdk/provider";
import { NotImplementedError } from "./errors.js";
import { PROVIDER_ID } from "./provider.js";

/**
 * Runs one model step through Grok Build. Implemented by the ACP session layer (ADR 0001, D2–D3):
 * it starts or reuses the session's `grok` process, sends the prompt and maps ACP updates to stream parts.
 */
export interface StepRunner {
  stream(modelId: string, options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult>;
}

/** OpenCode's AI SDK entry point for Grok Build models. */
export class GrokBuildLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = "v3";
  readonly provider = PROVIDER_ID;
  readonly supportedUrls = {};

  constructor(
    readonly modelId: string,
    private readonly runner: StepRunner,
  ) {}

  doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    return this.runner.stream(this.modelId, options);
  }

  // OpenCode streams chats; a non-streaming call (for example a title) is built from the stream in a later milestone.
  async doGenerate(_options: LanguageModelV3CallOptions): Promise<LanguageModelV3GenerateResult> {
    throw new NotImplementedError("Grok Build non-streaming generation is not implemented yet");
  }
}

/** Placeholder runner until the ACP session layer lands. */
export const unavailableRunner: StepRunner = {
  async stream() {
    throw new NotImplementedError("Grok Build sessions are not implemented yet");
  },
};
