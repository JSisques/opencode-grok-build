import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { createTurnResolver, type SessionDirectory } from "./turn.js";

function call(overrides: Partial<LanguageModelV3CallOptions> = {}): LanguageModelV3CallOptions {
  return { prompt: [], ...overrides } as LanguageModelV3CallOptions;
}

function sessionDirectory(directory: string, seen: string[] = []): SessionDirectory {
  return {
    async get(input) {
      seen.push(input.sessionID);
      return { location: { directory } };
    },
  };
}

const withSession = call({ headers: { "x-opencode-session-id": "ses_abc" } });

describe("createTurnResolver", () => {
  it("takes the session ID from the x-opencode-session-id header and looks the session up by it", async () => {
    const seen: string[] = [];
    const resolver = createTurnResolver(sessionDirectory("/work", seen));
    const target = await resolver(withSession);
    expect(target.sessionID).toBe("ses_abc");
    expect(seen).toEqual(["ses_abc"]);
  });

  it("reads the working directory from the session API", async () => {
    const resolver = createTurnResolver(sessionDirectory("/work/project"));
    const target = await resolver(withSession);
    expect(target.cwd).toBe("/work/project");
  });

  it("reads the reasoning effort from the provider's options", async () => {
    const resolver = createTurnResolver(sessionDirectory("/work"));
    const target = await resolver(
      call({
        headers: { "x-opencode-session-id": "ses_abc" },
        providerOptions: { "grok-build": { reasoningEffort: "high" } },
      }),
    );
    expect(target.effort).toBe("high");
  });

  it("leaves the effort undefined when the provider options carry none", async () => {
    const resolver = createTurnResolver(sessionDirectory("/work"));
    const target = await resolver(withSession);
    expect(target.effort).toBeUndefined();
  });

  it("rejects when the request carries no session header", async () => {
    const resolver = createTurnResolver(sessionDirectory("/work"));
    await expect(resolver(call())).rejects.toThrow(/x-opencode-session-id/);
  });
});