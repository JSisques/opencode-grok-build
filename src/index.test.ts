import { describe, expect, it } from "vitest";
import plugin from "./index.js";
import { createFakeContext } from "./testing/fake-context.js";

describe("plugin entry", () => {
  it("default-exports an OpenCode plugin named after the package", () => {
    expect(plugin.id).toBe("opencode-grok-build");
    expect(typeof plugin.setup).toBe("function");
  });

  it("registers the provider with the models saved from the last probe", async () => {
    const ctx = createFakeContext({
      storage: { models: { models: [{ id: "grok-4.7", name: "Grok 4.7", efforts: ["high"], contextWindow: 256000 }] } },
    });
    await plugin.setup(ctx.context);

    const added = ctx.providers.get("grok-build");
    expect(added?.info).toMatchObject({ id: "grok-build", name: "Grok Build", package: "aisdk:opencode-grok-build" });
    expect(added?.models.map((model) => model.id)).toEqual(["grok-4.7"]);
  });

  it("registers an empty provider when no models were saved yet", async () => {
    const ctx = createFakeContext({});
    await plugin.setup(ctx.context);
    expect(ctx.providers.get("grok-build")?.models).toEqual([]);
  });

  it("offers two /connect methods that leave the login to the grok CLI", async () => {
    const ctx = createFakeContext({});
    await plugin.setup(ctx.context);

    expect(ctx.integrations.get("grok-build")?.name).toBe("Grok Build");
    expect(ctx.methods.get("grok-build")).toEqual([
      { id: "grok-login", type: "external", label: "Grok Build login (run `grok login` in a terminal)" },
      { id: "grok-login-command", type: "command", label: "Sign in with the Grok Build CLI", command: ["grok", "login"] },
    ]);
  });

  it("uses the configured executable for the sign-in command", async () => {
    const ctx = createFakeContext({ options: { command: "C:\\tools\\grok.exe" } });
    await plugin.setup(ctx.context);
    expect(ctx.methods.get("grok-build")?.[1]).toMatchObject({ command: ["C:\\tools\\grok.exe", "login"] });
  });

  it("follows session deletion while loaded and stops following it on unload", async () => {
    const ctx = createFakeContext({});
    const cleanup = await plugin.setup(ctx.context);

    expect(ctx.subscriptions.map((subscription) => subscription.types)).toEqual([["session.deleted"]]);
    expect(ctx.subscriptions[0]?.signal?.aborted).toBe(false);
    expect(typeof cleanup).toBe("function");

    await (cleanup as () => Promise<void>)();
    expect(ctx.subscriptions[0]?.signal?.aborted).toBe(true);
  });

  it("supplies the Grok Build language model only for its own provider", async () => {
    const ctx = createFakeContext({});
    await plugin.setup(ctx.context);

    const hook = ctx.aisdkHooks.get("sdk");
    expect(hook?.options).toEqual({ providerID: "grok-build" });
    const event: { sdk?: { languageModel: (id: string) => { modelId: string; provider: string; specificationVersion: string } } } = {};
    await hook?.callback(event);
    const model = event.sdk?.languageModel("grok-4.7");
    expect(model).toMatchObject({ modelId: "grok-4.7", provider: "grok-build", specificationVersion: "v3" });
  });

  it("routes doStream through the ACP runner, not the placeholder", async () => {
    const ctx = createFakeContext({});
    await plugin.setup(ctx.context);

    const hook = ctx.aisdkHooks.get("sdk");
    const event: { sdk?: { languageModel: (id: string) => { doStream: (options: { prompt: [] }) => Promise<unknown> } } } = {};
    await hook?.callback(event);
    const model = event.sdk?.languageModel("grok-4.7");
    // The call carries no session header, so the resolver rejects before any Grok session opens.
    await expect(model?.doStream({ prompt: [] })).rejects.toThrow(/x-opencode-session-id/);
  });
});
