// Test-only stand-in for the parts of OpenCode's plugin context this plugin uses.
import type { Plugin } from "@opencode/plugin";

type Context = Parameters<Plugin.Plugin["setup"]>[0];

interface ProviderEntry {
  info: { id: string; name: string; activation?: string; package?: string };
  models: Array<{ id: string }>;
}

interface Hook {
  callback: (event: any) => Promise<void> | void;
  options: unknown;
}

export interface FakeContextInput {
  options?: Record<string, unknown>;
  storage?: Record<string, unknown>;
  /** Integration IDs that have an active `/connect` connection. */
  connected?: readonly string[];
}

export function createFakeContext(input: FakeContextInput) {
  const providers = new Map<string, ProviderEntry>();
  const integrations = new Map<string, { id: string; name: string }>();
  const methods = new Map<string, unknown[]>();
  const aisdkHooks = new Map<string, Hook>();
  const storage = new Map<string, unknown>(Object.entries(input.storage ?? {}));
  const registration = { dispose: async () => {} };
  const subscriptions: Array<{ types?: ReadonlyArray<string>; signal?: AbortSignal }> = [];
  // OpenCode keeps provider transforms and applies them again on `reload`.
  const providerTransforms: Array<(editor: unknown) => void> = [];
  const providerEditor = { add: (entry: ProviderEntry) => providers.set(entry.info.id, entry) };
  const stats = { providerReloads: 0, storageWrites: 0 };

  const context = {
    options: input.options ?? {},
    event: {
      // Never yields: tests only check what was subscribed and that unloading aborts it.
      subscribe: (options: { types?: ReadonlyArray<string>; signal?: AbortSignal }) => {
        subscriptions.push(options);
        return {
          async *[Symbol.asyncIterator]() {
            await new Promise((resolve) => options.signal?.addEventListener("abort", resolve, { once: true }));
          },
        };
      },
    },
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => {
        stats.storageWrites += 1;
        storage.set(key, value);
      },
      remove: async (key: string) => {
        storage.delete(key);
      },
      scan: async () => ({ entries: [] }),
    },
    provider: {
      transform: async (callback: (editor: unknown) => void) => {
        providerTransforms.push(callback);
        callback(providerEditor);
        return registration;
      },
      reload: async () => {
        stats.providerReloads += 1;
        for (const callback of providerTransforms) callback(providerEditor);
      },
    },
    session: {
      // The turn resolver reads a session's working directory; a test that reaches it gets a fixed one.
      get: async () => ({ location: { directory: "." } }),
    },
    integration: {
      transform: async (callback: (editor: unknown) => void) => {
        callback({
          update: (id: string, update: (integration: { id: string; name: string }) => void) => {
            const integration = integrations.get(id) ?? { id, name: id };
            update(integration);
            integrations.set(id, integration);
          },
          method: {
            update: (registrationInput: { integrationID: string; method: unknown }) => {
              const list = methods.get(registrationInput.integrationID) ?? [];
              list.push(registrationInput.method);
              methods.set(registrationInput.integrationID, list);
            },
          },
        });
        return registration;
      },
      connection: {
        active: async (integrationID: string) =>
          input.connected?.includes(integrationID) ? { integrationID, id: `con_${integrationID}` } : undefined,
        status: async () => {},
      },
    },
    aisdk: {
      hook: async (name: string, callback: Hook["callback"], options?: unknown) => {
        aisdkHooks.set(name, { callback, options });
        return registration;
      },
    },
  } as unknown as Context;

  return { context, providers, integrations, methods, aisdkHooks, storage, subscriptions, stats };
}
