import { Plugin } from "@opencode/plugin";
import { resolveConfig } from "./config.js";
import { registerIntegration } from "./integration.js";
import { GrokBuildLanguageModel, unavailableRunner } from "./language-model.js";
import { type GrokProcess, SessionProcesses, stopDeletedSessions } from "./process.js";
import { PROVIDER_ID, registerProvider } from "./provider.js";

export const PLUGIN_ID = "opencode-grok-build";

export default Plugin.define({
  id: PLUGIN_ID,
  setup: async (ctx) => {
    const config = resolveConfig(ctx.options ?? {}, process.env);
    // `ready` becomes ACP `initialize` when the session layer lands (issue #4).
    const processes = new SessionProcesses<GrokProcess>({ ...config, ready: async (grok) => grok });
    const lifecycle = new AbortController();
    // If the subscription fails, processes still stop when idle or when the plugin unloads.
    void stopDeletedSessions(ctx.event, processes, lifecycle.signal).catch(() => {});

    await registerProvider(ctx);
    await registerIntegration(ctx, config);
    await ctx.aisdk.hook(
      "sdk",
      (event) => {
        event.sdk = { languageModel: (modelId: string) => new GrokBuildLanguageModel(modelId, unavailableRunner) };
      },
      { providerID: PROVIDER_ID },
    );

    return async () => {
      lifecycle.abort();
      await processes.stopAll();
    };
  },
});
