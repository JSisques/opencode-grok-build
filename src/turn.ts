import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { PROVIDER_ID } from "./provider.js";
import { type TurnResolver, type TurnTarget } from "./step-runner.js";

/** The part of OpenCode's session API the resolver needs: a session's working directory. */
export interface SessionDirectory {
  get(input: { sessionID: string }): Promise<{ readonly location: { readonly directory: string } }>;
}

/**
 * Resolves one model call to its Grok Build target. The session ID is the header OpenCode stamps on every model
 * request — the session's own ID, not the `x-opencode-session` affinity group; the working directory comes from the
 * session; the reasoning effort is the selected variant's setting, which OpenCode delivers under the provider's
 * options. A call without the session header is rejected, never guessed.
 */
export function createTurnResolver(session: SessionDirectory): TurnResolver {
  return async (options: LanguageModelV3CallOptions): Promise<TurnTarget> => {
    const sessionID = options.headers?.["x-opencode-session-id"];
    if (sessionID === undefined || sessionID === "") {
      throw new Error("Grok Build model call is missing the x-opencode-session-id header");
    }
    const info = await session.get({ sessionID });
    const effort = options.providerOptions?.[PROVIDER_ID]?.["reasoningEffort"];
    return {
      sessionID,
      cwd: info.location.directory,
      effort: typeof effort === "string" ? effort : undefined,
    };
  };
}