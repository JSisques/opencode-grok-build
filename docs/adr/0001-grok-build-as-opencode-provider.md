# ADR 0001: Grok Build as an OpenCode model provider

- **Status:** Accepted (D3), after a feasibility spike against a real, signed-in `grok` (see "Spike results").
- **Date:** 2026-12-09
- **Context document:** [`docs/project-definition.md`](../project-definition.md) (Q1–Q17)

## Context

The user has a Grok Build plan (a legacy Cursor plan), no xAI API key and no SuperGrok / X Premium plan. OpenCode's built-in xAI subscription login targets SuperGrok / X Premium, so it does not cover this user. The goal is to use every model the Grok Build plan allows inside the user's own OpenCode setup, with working tools, as OpenCode's built-in **Claude Agent** provider does for Claude plans.

Sources checked on 2026-12-09. Paths are relative to each repository's default branch.

- OpenCode: `specs/v2/claude-agent-provider.md`, `packages/core/src/plugin/provider/claude-agent/`, `packages/plugin/src/` (`@opencode/plugin` 2.5.0 on npm).
- Grok Build: `crates/codegen/xai-grok-pager/docs/user-guide/15-agent-mode.md`, `07-mcp-servers.md`, `crates/codegen/xai-grok-agent/README.md`, `crates/codegen/xai-grok-agent/src/{config.rs,tool_list.rs}`, `crates/codegen/xai-grok-shell/README.md`, `crates/codegen/xai-grok-pager/src/app/effects/mod.rs`.

## Findings

### OpenCode side (verified in source)

1. **Claude Agent only uses the public plugin context.** Its modules take `Context` from `@opencode/plugin/effect/plugin` and use `ctx.provider`, `ctx.integration`, `ctx.aisdk`, `ctx.session`, `ctx.storage`, `ctx.event`, `ctx.websearch`. The only internal piece is the registration type. An external npm plugin can use the same surface.
2. **Provider and models:** `ctx.provider.transform` adds the provider and its models; `ctx.provider.reload()` refreshes them after the catalog changes (Claude Agent caches the catalog in `ctx.storage`).
3. **`/connect`:** `ctx.integration.transform` registers login methods. Relevant types: `external` (records the choice only, as Claude Agent's "Claude Code login" does) and `command` (a command OpenCode runs). `ctx.integration.connection.status` reports problems such as `needs_auth`.
4. **Model runtime:** `ctx.aisdk.hook("sdk", …, { providerID })` replaces the SDK with an object whose `languageModel(modelID)` returns an AI SDK `LanguageModelV3` implementation. That class is where the external harness is driven.
5. **Lifecycle hooks:** session events (`session.execution.*`, `session.deleted`) and `ctx.session.hook("experimental.idle")` manage process lifetime.

### Grok Build side

1. **ACP agent:** `grok agent stdio` speaks ACP (JSON-RPC over stdio). Options go between `agent` and `stdio` (`--model`, `--always-approve`, `--reauth`, `--agent-profile`). [V, `15-agent-mode.md`]
2. **Sessions:** create, load and resume. `session/new` takes `cwd`, `mcpServers` and `_meta` (`rules`, `systemPromptOverride`, `agentProfile`, `yoloMode`, `autoMode`). [V]
3. **Models and effort:** `session/new` and `session/load` return `configOptions` with `model` and `reasoning_effort`, changed with `session/set_config_option`. [V] The exact way to list every allowed model is to be confirmed in the spike.
4. **Streaming:** `session/update` with `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `plan`, plus `x.ai/*` extension notifications. [V]
5. **Built-in tools can be removed.** An agent profile (file, or inline JSON in `_meta.agentProfile`) has a `tools` allowlist and a `disallowedTools` denylist, plus `promptMode`, `agentsMd` and `skills`. [V, `xai-grok-agent/README.md`, `config.rs`] The `--tools` / `--disallowed-tools` CLI flags are **headless-only**, so agent mode must use the profile. [V, `xai-grok-shell/README.md`]
6. **MCP tools are always deferred.** Grok exposes MCP tools only through two meta-tools, `search_tool` and `use_tool`, with catalog keys `server__tool`. Under a `tools` allowlist, MCP access stays on through those meta-tools. [V, `07-mcp-servers.md`, `tool_list.rs`] This is the "tool search" behavior that Claude Agent explicitly turns off, and here it cannot be turned off.
7. **Login:** credentials live in `~/.grok/auth.json`. ACP extension methods `x.ai/auth/get_url` (returns `auth_url`, `mode`, `external_provider`) and `x.ai/auth/submit_code` (`{ code }`) drive the sign-in; the TUI itself uses them over ACP. [V, `effects/mod.rs`] `grok login` and `grok login --device-auth` exist on the CLI. [V, `02-authentication.md`]
8. **Permissions:** without always-approve, the agent sends permission requests to the client. [V]

## Decision

Build `opencode-grok-build` as an **independent OpenCode plugin** that registers a **`grok-build` model provider**, mirroring Claude Agent's architecture with Grok Build's ACP agent as the harness.

```text
OpenCode session
  │  LanguageModelV3.doStream()
  ▼
GrokBuildLanguageModel (this plugin)
  │  ACP client (@agentclientprotocol/sdk) over stdio
  ▼
grok agent stdio  (user's own install and login)
  │  model calls OpenCode tools via use_tool → MCP
  ▼
Tool bridge MCP server (this plugin, 127.0.0.1)
  │  holds each call until OpenCode runs the tool
  ▼
OpenCode tool execution + permissions
```

### D1. Plugin registration
- `ctx.provider.transform`: provider `grok-build`, display name "Grok Build". Models come from Grok Build at runtime and are cached in `ctx.storage`, never hardcoded (Q10).
- `ctx.integration.transform`, two methods (Q16):
  - `external`: "Grok Build login (grok login)", the user signs in in a terminal.
  - `command`: runs `grok login` so the user can sign in without leaving OpenCode.
  - Both leave tokens in Grok Build's own store. The plugin never reads, stores or logs them, and never calls xAI itself.
- `ctx.integration.connection.status` reports "not installed" and "not signed in" as `needs_auth`.
- `ctx.aisdk.hook("sdk")` supplies `GrokBuildLanguageModel` for the `grok-build` provider.
- Skipped where OpenCode cannot start local processes (remote workspaces), like Claude Agent.

### D2. Process, connection and session lifecycle
- One `grok agent stdio` process per OpenCode session. ACP `initialize` once per process, then `session/new` (or `session/load` to resume).
- The process stops after an idle period and when its session is deleted. Time spent waiting on an OpenCode tool or permission prompt is not idle.
- Executable resolved from `PATH` or an override environment variable. On Windows, resolve `.exe`/`.cmd` correctly and kill the whole process tree on shutdown (Q17).
- Never started with `--always-approve`, `yoloMode` or `autoMode` (Q14).

### D3. Tools (preferred mode)
- The plugin runs a local **tool bridge MCP server** (loopback only, per-process secret) that lists the OpenCode tools offered for the current step and passes it in `session/new` `mcpServers`.
- An inline `_meta.agentProfile` sets a `tools` allowlist that keeps only the bridge's tools, removing Grok's built-in file, shell and web tools.
- When Grok calls a bridge tool, the MCP handler **holds** the call. `doStream` emits the tool call to OpenCode and ends the step. OpenCode runs the tool with its own permissions. The next `doStream` carries the result, which resolves the held call. Same pattern as Claude Agent's `tools/pending.ts`.
- Grok's permission requests for bridge tools are answered with "allow once", because OpenCode already applies its own permission check when it runs the tool. Any other permission request is **denied**.
- Known cost: OpenCode tools reach the model through `search_tool` / `use_tool`, not as first-class functions (Finding 6). Tool-call quality and latency must be measured in the spike.

### D4. Tools (fallback mode)
Used only if D3 is not workable (Q13). Grok keeps its built-in tools. Every ACP permission request is relayed to OpenCode's permission system; anything that cannot be relayed is denied (Q14). Grok's tool calls are shown as results, not replayable OpenCode tool calls.

### D5. Instructions, history and settings
- OpenCode's agent prompt, `AGENTS.md`, skills and MCP instructions are passed through `_meta.rules` (or `promptMode` in the profile). Profile `agentsMd: false` avoids Grok loading `AGENTS.md` a second time.
- OpenCode's history is the source of truth. MVP: one Grok session per OpenCode session, resumed with `session/load`. Catch-up after a model switch, edit or undo follows Claude Agent's design in a later phase.
- Grok's own user configuration (its MCP servers, skills, hooks, memory) should not leak into these sessions. How to isolate it is an open item for the spike.

### D6. Dependencies
- `@opencode/plugin` (OpenCode's public plugin API).
- `@agentclientprotocol/sdk` (official ACP TypeScript SDK; no hand-written ACP).
- `@modelcontextprotocol/sdk` for the tool bridge server.
- The AI SDK provider types for `LanguageModelV3`.

## Alternatives considered

- **Delegated sub-agent with Opus as orchestrator** (original brief): discarded by the user (Q6). It does not give model selection in `/models`.
- **Call xAI's subscription endpoint directly with OAuth**: borrows Grok CLI's client id, is not endorsed for third parties, and does not cover a legacy Cursor plan. Rejected.
- **Grok's built-in tools as the default**: kept only as the fallback (D4), because it splits the permission system and breaks history parity.
- **Contribute to OpenCode core**: possible later (Q15), not now.

## Consequences

- Positive: uses the user's own Grok Build login and plan; one permission system; OpenCode keeps MCPs, skills, history and compaction.
- Negative: OpenCode tools go through Grok's deferred `use_tool` indirection; Grok Build's ACP extensions and agent-profile schema are vendor-specific and may change between releases; one process per session costs memory.
- Risk: xAI may restrict which plans or clients can use agent mode. The plugin surfaces Grok Build's own errors and never works around limits.

## Validation (feasibility spike, before implementation)

Requires `grok` installed and signed in with the user's plan, on Windows.

1. `initialize` + `session/new`: record `authMethods`, `agentCapabilities` and `configOptions`; confirm the full model list.
2. Inline `agentProfile` with a `tools` allowlist: confirm built-in tools are gone and only bridge tools remain.
3. Bridge MCP server in `mcpServers`: confirm Grok can find and call a bridge tool, and that a held call can wait for minutes without timing out.
4. Permission requests: which arrive for bridge tools, and their shape.
5. Isolation: whether `~/.grok` MCP servers, skills and hooks load into the session, and how to turn them off.
6. Sign-in: behavior of `grok login` when run by OpenCode's `command` method.

The ADR moves to **Accepted** (D3) or **Accepted with fallback** (D4) based on these results.

## Spike results

Environment: Windows 11, `grok 1.0.106` installed with WinGet (`xAI.GrokBuild`), signed in with the user's legacy Cursor plan. Process started as `grok agent --no-leader stdio` in an empty temporary directory.

### Step 1: `initialize` + `session/new` (2026-12-09, no prompt sent)

- Both calls succeeded with the cached login. No sign-in prompt and no agent-to-client requests.
- `authMethods`: `cached_token` ("Cached token from ~/.grok/auth.json") and `grok.com` ("Sign in with Grok"). `_meta.defaultAuthMethodId` = `cached_token`.
- `agentCapabilities`: `loadSession: true`; prompt images and embedded context supported, audio not; MCP over `http` and `sse` (plus stdio, the ACP baseline); session `list`, `resume` and `close`.
- **Models:** `_meta.modelState.availableModels` and the `model` config option list **only `grok-4.7`** (256k context, 500k window available; `agentType: grok-build-plan`). No Composer and no third-party models are offered to this account through the CLI. The `_x.ai/models/update` notification carries the same single model.
- `reasoning_effort` options: `xhigh`, `high` (default), `medium`, `low`.
- Notifications during startup use the `_x.ai/*` prefix (with a leading underscore), not `x.ai/*` as the docs show: `session/setup`, `models/update`, `mcp/*`, `settings/update`, `announcements/update`.
- `initialize` `_meta.availableCommands` includes Grok slash commands such as `/compact`, `/always-approve`, `/goal`, `/workflow`.

**Impact:** Q10 ("every model the plan offers") is satisfied by runtime discovery, but in practice the CLI currently offers a single model for this plan. Grok Build's desktop app model list (Claude, GPT, Gemini) is **not** reachable through `grok agent`.

### Steps 2–4: tool allowlist, bridge MCP server, held call, permissions (2026-12-09)

Setup: a local MCP server (streamable HTTP, JSON responses, `127.0.0.1`, bearer secret) named `opencode` with one tool, `read`, whose handler waits 15 s before answering. `session/new` passed it in `mcpServers` with `_meta.agentProfile = { name, description, tools: ["mcp__opencode__*"], agentsMd: false }`. Effort set to `low`. One prompt asked the model to list its tools, say whether it had a shell, and read `hello.txt` with the OpenCode tool.

Observed:
- **Built-in tools removed.** The model listed only `search_tool` and `use_tool` and answered `NO_SHELL`. (Step 2: confirmed.)
- **Bridge works.** Grok called the MCP server in order `server/discover`, `initialize`, `notifications/initialized`, `tools/list`, `tools/call`. The model replied `CONTENT: SPIKE-OK-42`. (Step 3: confirmed.)
- **Held call works.** The `tools/call` was held 15 s with no timeout or retry; the turn resumed when the server answered. Grok's documented MCP tool timeout default is 6000 s; holds of several minutes are not yet tested.
- **Correlation.** ACP emits `tool_call` for `use_tool` (with `toolCallId` and `rawInput.tool_name` / `tool_input`) **before** the MCP `tools/call` arrives; the MCP request itself carries no ACP id. The plugin can match them by order and tool name, with calls handled one at a time (same constraint as Claude Agent).
- **Permissions.** Exactly one `session/request_permission` arrived, for the `use_tool` call, before the MCP call. `toolCall.title` = `opencode__read`, `rawInput` = `{ variant: "UseTool", tool_name, tool_input }`; options `allow-once`, `always-allow`, `reject-once`. `search_tool` did not ask. (Step 4: confirmed; D3's "allow once for bridge tools, deny the rest" maps directly.)
- **Cost of deferral.** One tool use took 3 model calls (`search_tool`, then `use_tool`, then the answer) and about 29 s, 15 s of which was the deliberate hold. Mitigation to test: list the bridge tools and their schemas in `_meta.rules` so the model can call `use_tool` directly.
- `available_commands_update` is sent repeatedly and can be ignored by the plugin.

Still pending:
- Step 5 (isolation): this account has no Grok MCP servers configured. Whether `~/.grok/skills` loads into the session was not checked.
- Step 6 (sign-in through OpenCode's `command` method): not tested; the account was already signed in.
- Holds of several minutes, cancellation (`session/cancel`) while a call is held, and `session/load` resume.

**Status change:** D3 (OpenCode tools only) is feasible. This ADR is **Accepted** with D3 as the implementation path; D4 stays as a documented fallback.
