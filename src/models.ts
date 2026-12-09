import type { Plugin } from "@opencode/plugin";
import { type Catalog, type CatalogModel, parseCatalog, parseModelState } from "./catalog.js";
import type { SessionProcesses } from "./process.js";
import { CATALOG_KEY, PROVIDER_ID } from "./provider.js";

type Context = Parameters<Plugin.Plugin["setup"]>[0];

/** Receives one line per catalog event. It never gets credentials. */
export type CatalogLog = (message: string) => void;

/**
 * Grok Build's model list as last reported (Q10): read from plugin storage at start, replaced when a `grok`
 * process reports another list, then saved and the provider reloaded. No model ID is ever hardcoded.
 */
export class ModelCatalog {
  /** Updates run one after another so that storage and the provider end with the last reported list. */
  private queue: Promise<void> = Promise.resolve();

  private constructor(
    private readonly ctx: Context,
    private current: Catalog,
    private readonly log: CatalogLog,
  ) {}

  static async load(ctx: Context, log: CatalogLog = () => {}): Promise<ModelCatalog> {
    return new ModelCatalog(ctx, parseCatalog(await ctx.storage.get(CATALOG_KEY)), log);
  }

  get models(): readonly CatalogModel[] {
    return this.current.models;
  }

  /**
   * Applies a Grok Build `modelState` (`initialize` `_meta.modelState` or `_x.ai/models/update`). A state without
   * usable models is ignored: a malformed message must not empty the provider. Never rejects; failures are logged.
   */
  update(state: unknown): Promise<void> {
    const models = parseModelState(state);
    this.queue = this.queue.then(() => this.apply(models));
    return this.queue;
  }

  /** Resolves once every update reported so far is applied. */
  settled(): Promise<void> {
    return this.queue;
  }

  private async apply(models: CatalogModel[]): Promise<void> {
    if (models.length === 0 || sameModels(models, this.current.models)) return;
    this.current = { models };
    try {
      await this.ctx.storage.set(CATALOG_KEY, this.current);
      await this.ctx.provider.reload();
      this.log(`model catalog updated: ${models.length} model(s)`);
    } catch (error) {
      this.log(`could not save the model catalog: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function sameModels(a: readonly CatalogModel[], b: readonly CatalogModel[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Process key of the model probe. OpenCode session IDs start with `ses_`, so it never matches one. */
export const PROBE_SESSION = "grok-build:model-probe";

/**
 * When no catalog is saved and the provider is connected, starts `grok agent stdio` once so that `initialize`
 * reports the models (the process's `connectAgent` hands them to `catalog`), then stops it. No session is opened
 * and no prompt is sent.
 */
export async function probeModels(
  ctx: Context,
  processes: SessionProcesses<unknown>,
  catalog: ModelCatalog,
): Promise<void> {
  if (catalog.models.length > 0) return;
  if ((await ctx.integration.connection.active(PROVIDER_ID)) === undefined) return;
  try {
    const lease = await processes.acquire(PROBE_SESSION);
    lease.release();
  } finally {
    await processes.stop(PROBE_SESSION, "model probe done");
  }
  // `connectAgent` reported the models before `acquire` returned; wait until they are saved.
  await catalog.settled();
}
