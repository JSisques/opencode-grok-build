import { Model, type Plugin } from "@opencode/plugin";
import type { CatalogModel } from "./catalog.js";

type Context = Parameters<Plugin.Plugin["setup"]>[0];

export const PROVIDER_ID = "grok-build";
/** Package name OpenCode passes to the `aisdk` hooks for this provider. */
export const PACKAGE = "opencode-grok-build";
/** Storage key of the model list saved from the last Grok Build probe. */
export const CATALOG_KEY = "models";

export function providerInfo() {
  return {
    id: PROVIDER_ID,
    name: "Grok Build",
    activation: "auto" as const,
    package: `aisdk:${PACKAGE}`,
  };
}

export function toModel(model: CatalogModel): Model.Info {
  const defaults = Model.Info.default(PROVIDER_ID as never, Model.ID.make(model.id));
  return {
    ...defaults,
    name: model.name,
    // Grok Build reports the context window but not the output limit. 0 means unknown in OpenCode.
    limit: { context: model.contextWindow ?? defaults.limit.context, output: 0 },
    capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
    variants: model.efforts.map((effort) => ({ id: Model.VariantID.make(effort), settings: { reasoningEffort: effort } })),
    // Usage is covered by the user's Grok Build plan.
    cost: [],
  };
}

/**
 * Adds the provider with the catalog's current models. OpenCode applies the transform again on
 * `ctx.provider.reload()`, so it reads the catalog each time instead of capturing one list.
 */
export async function registerProvider(ctx: Context, catalog: { readonly models: readonly CatalogModel[] }): Promise<void> {
  await ctx.provider.transform((editor) => {
    editor.add({ info: providerInfo() as never, models: catalog.models.map(toModel) });
  });
}
