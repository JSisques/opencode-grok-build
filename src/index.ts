import { Plugin } from "@opencode/plugin";
import { type AcpAgent, AcpSessions, connectAgent } from "./acp.js";
import { resolveConfig } from "./config.js";
import { registerIntegration } from "./integration.js";
import { GrokBuildLanguageModel, unavailableRunner } from "./language-model.js";
import { SessionProcesses, stopDeletedSessions } from "./process.js";
import { PROVIDER_ID, registerProvider } from "./provider.js";

export const PLUGIN_ID = "opencode-grok-build";

export default Plugin.define({
  id: PLUGIN_ID,
  setup: async (ctx) => {
    const config = resolveConfig(ctx.options ?? {}, process.env);
    const processes = new SessionProcesses<AcpAgent>({ ...config, ready: connectAgent });
    // The step runner (issue #6) opens each turn's Grok session through `sessions`.
    const sessions = new AcpSessions(processes, (message) => console.error(`[${PLUGIN_ID}] ${message}`));
    const lifecycle = new AbortController();
    // If the subscription fails, processes still stop when idle or when the plugin unloads.
    void stopDeletedSessions(ctx.event, sessions, lifecycle.signal).catch(() => {});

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
