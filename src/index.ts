import { Plugin } from "@opencode/plugin";
import { resolveConfig } from "./config.js";
import { registerIntegration } from "./integration.js";
import { GrokBuildLanguageModel, unavailableRunner } from "./language-model.js";
import { PROVIDER_ID, registerProvider } from "./provider.js";

export const PLUGIN_ID = "opencode-grok-build";

export default Plugin.define({
  id: PLUGIN_ID,
  setup: async (ctx) => {
    const config = resolveConfig(ctx.options ?? {}, process.env);
    await registerProvider(ctx);
    await registerIntegration(ctx, config);
    await ctx.aisdk.hook(
      "sdk",
      (event) => {
        event.sdk = { languageModel: (modelId: string) => new GrokBuildLanguageModel(modelId, unavailableRunner) };
      },
      { providerID: PROVIDER_ID },
    );
  },
});
