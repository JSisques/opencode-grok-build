import { Plugin } from "@opencode/plugin";
import { type AcpAgent, AcpSessions, connectAgent } from "./acp.js";
import { resolveConfig } from "./config.js";
import { registerIntegration } from "./integration.js";
import { GrokBuildLanguageModel } from "./language-model.js";
import { ModelCatalog, probeModels } from "./models.js";
import { SessionProcesses, stopDeletedSessions } from "./process.js";
import { PROVIDER_ID, registerProvider } from "./provider.js";
import { AcpStepRunner } from "./step-runner.js";
import { startToolBridge } from "./tool-bridge.js";
import { createTurnResolver } from "./turn.js";

export const PLUGIN_ID = "opencode-grok-build";

export default Plugin.define({
  id: PLUGIN_ID,
  setup: async (ctx) => {
    const config = resolveConfig(ctx.options ?? {}, process.env);
    const log = (message: string) => console.error(`[${PLUGIN_ID}] ${message}`);
    const catalog = await ModelCatalog.load(ctx, log);
    // Every process reports Grok Build's models, at `initialize` and on `_x.ai/models/update`.
    const onModels = (modelState: unknown) => void catalog.update(modelState);
    // Each process gets its own tool bridge (issue #7), closed when the process exits.
    const processes = new SessionProcesses<AcpAgent>({
      ...config,
      ready: (grok) => connectAgent(grok, { onModels, startBridge: startToolBridge }),
    });
    const sessions = new AcpSessions(processes, log);
    // The step runner (issue #6) resolves each model call to its OpenCode session and opens the Grok session through `sessions`.
    const runner = new AcpStepRunner(sessions, createTurnResolver(ctx.session));
    const lifecycle = new AbortController();
    // If the subscription fails, processes still stop when idle or when the plugin unloads.
    void stopDeletedSessions(ctx.event, sessions, lifecycle.signal).catch(() => {});

    await registerProvider(ctx, catalog);
    // In the background: OpenCode's start must not wait for `grok`. Unloading stops the probe process.
    void probeModels(ctx, processes, catalog).catch((error: unknown) =>
      log(`could not read the Grok Build models: ${error instanceof Error ? error.message : String(error)}`),
    );
    await registerIntegration(ctx, config);
    await ctx.aisdk.hook(
      "sdk",
      (event) => {
        event.sdk = { languageModel: (modelId: string) => new GrokBuildLanguageModel(modelId, runner) };
      },
      { providerID: PROVIDER_ID },
    );

    return async () => {
      lifecycle.abort();
      await processes.stopAll();
    };
  },
});
