import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { type AcpAgent, AcpSessions, connectAgent } from "./acp.js";
import { ModelCatalog, PROBE_SESSION, probeModels } from "./models.js";
import { SessionProcesses } from "./process.js";
import { registerProvider } from "./provider.js";
import { createFakeContext } from "./testing/fake-context.js";

const FAKE_ACP_GROK = fileURLToPath(new URL("./testing/fake-acp-grok.mjs", import.meta.url));

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function state(...ids: string[]) {
  return {
    currentModelId: ids[0],
    availableModels: ids.map((modelId) => ({
      modelId,
      name: `Model ${modelId}`,
      _meta: { totalContextTokens: 256000, supportsReasoningEffort: true, reasoningEfforts: [{ id: "high", value: "high" }] },
    })),
  };
}

const saved = (...ids: string[]) => ({
  models: ids.map((id) => ({ id, name: `Model ${id}`, efforts: ["high"], contextWindow: 256000 })),
});

async function loaded(input: Parameters<typeof createFakeContext>[0] = {}) {
  const ctx = createFakeContext(input);
  const catalog = await ModelCatalog.load(ctx.context);
  await registerProvider(ctx.context, catalog);
  return { ctx, catalog };
}

/** Plugin wiring against the fake ACP agent: every process reports its models to `catalog`. */
function grok(catalog: ModelCatalog, env: Record<string, string> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "grok-models-"));
  const logFile = path.join(dir, "calls.jsonl");
  const processes = new SessionProcesses<AcpAgent>({
    command: "grok",
    idleTimeoutMs: 60_000,
    startupTimeoutMs: 10_000,
    ready: (process) => connectAgent(process, { onModels: (models) => void catalog.update(models) }),
    launch: () => ({ file: process.execPath, args: [FAKE_ACP_GROK] }),
    env: { ...process.env, FAKE_GROK_LOG: logFile, ...env },
  });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  cleanups.push(() => processes.stopAll());
  const methods = (): string[] =>
    existsSync(logFile)
      ? readFileSync(logFile, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => (JSON.parse(line) as { method: string }).method)
      : [];
  return { dir, processes, methods };
}

describe("ModelCatalog", () => {
  it("saves a changed catalog to plugin storage and reloads the provider", async () => {
    const { ctx, catalog } = await loaded({ storage: { models: saved("grok-4.7") } });

    await catalog.update(state("grok-4.7", "grok-5"));

    expect(ctx.storage.get("models")).toEqual(saved("grok-4.7", "grok-5"));
    expect(ctx.stats.providerReloads).toBe(1);
    expect(ctx.providers.get("grok-build")?.models.map((model) => model.id)).toEqual(["grok-4.7", "grok-5"]);
  });

  it("leaves storage and the provider alone when the catalog did not change", async () => {
    const { ctx, catalog } = await loaded({ storage: { models: saved("grok-4.7") } });

    await catalog.update(state("grok-4.7"));

    expect(ctx.stats.storageWrites).toBe(0);
    expect(ctx.stats.providerReloads).toBe(0);
  });

  it("ignores a model state without usable models instead of emptying the catalog", async () => {
    const { ctx, catalog } = await loaded({ storage: { models: saved("grok-4.7") } });

    await catalog.update({ availableModels: [{ name: "no id" }] });
    await catalog.update(undefined);

    expect(ctx.storage.get("models")).toEqual(saved("grok-4.7"));
    expect(ctx.stats.providerReloads).toBe(0);
  });

  it("applies concurrent updates in arrival order", async () => {
    const { ctx, catalog } = await loaded({});

    await Promise.all([catalog.update(state("a")), catalog.update(state("a", "b")), catalog.update(state("c"))]);

    expect(ctx.storage.get("models")).toEqual(saved("c"));
    expect(ctx.providers.get("grok-build")?.models.map((model) => model.id)).toEqual(["c"]);
  });
});

describe("catalog updates from Grok Build", () => {
  it("updates the saved catalog from `_x.ai/models/update`", async () => {
    const { ctx, catalog } = await loaded({ storage: { models: saved("grok-4.7") } });
    const { dir, processes } = grok(catalog, { FAKE_GROK_MODELS_UPDATE: "grok-4.7,grok-5" });

    const turn = await new AcpSessions(processes).open("ses_1", { cwd: dir });
    turn.release();
    await expect.poll(() => ctx.storage.get("models")).toEqual(saved("grok-4.7", "grok-5"));
    expect(ctx.providers.get("grok-build")?.models.map((model) => model.id)).toEqual(["grok-4.7", "grok-5"]);
  });
});

describe("probeModels", () => {
  it("asks Grok Build for its models through `initialize` only, then stops the probe process", async () => {
    const { ctx, catalog } = await loaded({ connected: ["grok-build"] });
    const { processes, methods } = grok(catalog, { FAKE_GROK_MODELS: "grok-4.7,grok-5" });

    await probeModels(ctx.context, processes, catalog);

    expect(methods()).toEqual(["initialize"]);
    expect(ctx.storage.get("models")).toEqual(saved("grok-4.7", "grok-5"));
    expect(ctx.stats.providerReloads).toBe(1);
    expect(ctx.providers.get("grok-build")?.models.map((model) => model.id)).toEqual(["grok-4.7", "grok-5"]);
    expect(processes.has(PROBE_SESSION)).toBe(false);
  });

  it("does not start Grok Build when a catalog is already saved", async () => {
    const { ctx, catalog } = await loaded({ connected: ["grok-build"], storage: { models: saved("grok-4.7") } });
    const { processes, methods } = grok(catalog);

    await probeModels(ctx.context, processes, catalog);

    expect(methods()).toEqual([]);
  });

  it("does not start Grok Build while the provider is not connected", async () => {
    const { ctx, catalog } = await loaded({});
    const { processes, methods } = grok(catalog);

    await probeModels(ctx.context, processes, catalog);

    expect(methods()).toEqual([]);
    expect(ctx.storage.get("models")).toBeUndefined();
  });
});
