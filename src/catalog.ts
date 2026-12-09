/** A model as Grok Build advertises it, kept between starts so OpenCode can list models without running `grok`. */
export interface CatalogModel {
  readonly id: string;
  readonly name: string;
  /** Reasoning effort levels, in Grok Build's order. Empty when the model has none. */
  readonly efforts: readonly string[];
  readonly contextWindow?: number;
}

export interface Catalog {
  readonly models: readonly CatalogModel[];
}

export const EMPTY_CATALOG: Catalog = { models: [] };

/**
 * Reads the model list from Grok Build's ACP `modelState`
 * (`initialize` `_meta.modelState`, or the `_x.ai/models/update` notification).
 * Malformed entries are skipped, never guessed.
 */
export function parseModelState(state: unknown): CatalogModel[] {
  if (!isRecord(state) || !Array.isArray(state.availableModels)) return [];
  const models: CatalogModel[] = [];
  for (const entry of state.availableModels) {
    if (!isRecord(entry) || typeof entry.modelId !== "string" || entry.modelId === "") continue;
    const meta = isRecord(entry._meta) ? entry._meta : {};
    const model: { -readonly [K in keyof CatalogModel]: CatalogModel[K] } = {
      id: entry.modelId,
      name: typeof entry.name === "string" && entry.name !== "" ? entry.name : entry.modelId,
      efforts: meta.supportsReasoningEffort === true ? efforts(meta.reasoningEfforts) : [],
    };
    if (isPositiveNumber(meta.totalContextTokens)) model.contextWindow = meta.totalContextTokens;
    models.push(model);
  }
  return models;
}

/** Validates a catalog read back from storage. Anything unexpected yields an empty catalog. */
export function parseCatalog(value: unknown): Catalog {
  if (!isRecord(value) || !Array.isArray(value.models)) return EMPTY_CATALOG;
  const valid = value.models.every(
    (model) =>
      isRecord(model) &&
      typeof model.id === "string" &&
      typeof model.name === "string" &&
      Array.isArray(model.efforts) &&
      model.efforts.every((effort) => typeof effort === "string") &&
      (model.contextWindow === undefined || isPositiveNumber(model.contextWindow)),
  );
  return valid ? (value as unknown as Catalog) : EMPTY_CATALOG;
}

function efforts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((effort) => {
    if (typeof effort === "string" && effort !== "") return [effort];
    if (isRecord(effort) && typeof effort.value === "string" && effort.value !== "") return [effort.value];
    return [];
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}
