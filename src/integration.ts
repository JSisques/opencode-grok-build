import type { Plugin } from "@opencode/plugin";
import type { GrokBuildConfig } from "./config.js";
import { PROVIDER_ID } from "./provider.js";

type Context = Parameters<Plugin.Plugin["setup"]>[0];

export const EXTERNAL_METHOD_ID = "grok-login";
export const COMMAND_METHOD_ID = "grok-login-command";

/**
 * Registers the `/connect` methods (ADR 0001, D1). Both leave the login to the `grok` CLI:
 * the plugin never reads, stores or forwards Grok Build credentials.
 */
export async function registerIntegration(ctx: Context, config: GrokBuildConfig): Promise<void> {
  await ctx.integration.transform((editor) => {
    editor.update(PROVIDER_ID, (integration) => {
      integration.name = "Grok Build";
    });
    editor.method.update({
      integrationID: PROVIDER_ID,
      method: { id: EXTERNAL_METHOD_ID, type: "external", label: "Grok Build login (run `grok login` in a terminal)" },
    });
    editor.method.update({
      integrationID: PROVIDER_ID,
      method: {
        id: COMMAND_METHOD_ID,
        type: "command",
        label: "Sign in with the Grok Build CLI",
        command: [config.command, "login"],
      },
    });
  });
}
