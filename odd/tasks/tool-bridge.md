# Feature: tool-bridge (issue #7)

Objective: bridge OpenCode's tools to Grok through a loopback MCP server the plugin runs per Grok process; held `tools/call` requests are resolved by the next `doStream`. Branch: `feat/tool-bridge` (from `feat/stream-parts` at `4e0367f`, because it builds on the unmerged #6 runner). Delivery: `ask-on-risk`. Test runner: Vitest (`pnpm vitest run <file>`); full gate `pnpm check`.

## Specs

Issue #7 "Bridge OpenCode tools to Grok through a local MCP server", quoted verbatim:

> Grok reaches OpenCode's tools through an MCP server the plugin runs. Each call is held until OpenCode runs the tool and sends the result in the next step.

- S1. "The MCP server listens on loopback only, with a per-process bearer secret, and is passed in `session/new` `mcpServers`."
- S2. "It lists the OpenCode tools offered for the current step."
- S3. "A `tools/call` is held; `doStream` emits the tool call to OpenCode and ends the step; the next `doStream` resolves the held call with OpenCode's result."
- S4. "Calls are matched to the ACP `tool_call` by order and tool name, one at a time."
- S5. "Holds longer than several minutes do not time out."
- S6. "Integration tests use a fake ACP agent."
- S7. Design reference: `docs/adr/0001-grok-build-as-opencode-provider.md` (D3, spike steps 3 and 4): streamable HTTP with JSON responses on `127.0.0.1`, bearer secret, MCP server name `opencode`, `@modelcontextprotocol/sdk` (D6).

Assumptions (not in the issue, to confirm against real Grok later):
- A1. The ACP `tool_call` for a bridge tool carries `rawInput.tool_name` either as the bare OpenCode tool name or prefixed (`opencode__<name>` / `mcp__opencode__<name>`); matching strips those prefixes.
- A2. The ACP `toolCallId` becomes the AI SDK `toolCallId` emitted to OpenCode.
- A3. The held `session/prompt` stays in flight across `doStream` calls; the process lease is kept while a call is held.
- A4. If the next `doStream` for the session carries no result for the held call (user moved on, or aborted), the held call is answered with an MCP error, the old prompt is cancelled, and the new turn starts normally.
- Out of scope: the permission policy (issue #8). Real Grok asks `session/request_permission` per `use_tool` and today's handler denies everything, so end-to-end use with real Grok needs #8.

## Tasks

| ID | Specs | Files | Risk | Route | Status | Commit |
|----|-------|-------|------|-------|--------|--------|
| T1 | S1, S2, S7 | `src/tool-bridge.ts`, `src/tool-bridge.test.ts` | item 2 (bearer secret guard) | delegated | done (RED module missing → GREEN 8/8; verify: no blockers) | `f700111` |
| T2 | S3, S5 | `src/tool-bridge.ts`, `src/tool-bridge.test.ts` | item 4 (held requests) | delegated | in progress | |
| T3 | S4 | `src/tool-matcher.ts`, `src/tool-matcher.test.ts` | none | delegated | pending | |
| T4 | S3 | `src/prompt.ts`, `src/prompt.test.ts` | none | delegated | pending | |
| T5 | S6 | `src/testing/fake-acp-grok.mjs`, `src/testing/fake-acp-grok.test.ts` | none | delegated | pending | |
| T6 | S1 | `src/acp.ts`, `src/acp.test.ts`, `src/index.ts` | item 4 (bridge lifetime with the process) | delegated | pending | |
| T7 | S2, S3, S4, S6 | `src/step-runner.ts`, `src/step-runner.tool-bridge.test.ts` | item 4 (turn spans steps) | delegated | pending | |
| T8 | S3, A4 | `src/step-runner.ts`, `src/step-runner.tool-bridge.test.ts` | item 4 | delegated | pending | |
| T9 | S1–S5 | `README.md` | none | delegated | pending | |

Route evidence: full delegation mode requested for this issue (L1); explore and workers run one at a time on the local model; verify on Opus once at the end, plus T1 (item 2) per task.

## Log

- L1 (2026-12-10, user): "# Full Delegation Mode\n\nInput: https://github.com/JSisques/opencode-grok-build/issues/7" (full-delegation instructions in the conversation).
- L2 (2026-12-10): Explore (Engram `architecture/tool-bridge-issue-7`): no bridge code exists; `OpenOptions.mcpServers` is forwarded to `session/new`/`session/load` (src/acp.ts:104-171) but `AcpStepRunner` passes none (src/step-runner.ts:64); stream mapper drops `tool_call` updates (src/stream-mapping.ts:40-43); `toAcpPrompt` throws on tool-result-only prompts (src/prompt.ts:10-19); `GrokProcess.lease()` is meant to be held by held tool calls (src/process.ts:195-209); `@modelcontextprotocol/sdk` ^1.32.2 already a dependency; Node `http.Server.requestTimeout` defaults to 300 s (must be disabled for S5); MCP SDK client request timeout 60 s (client side only); Grok's MCP tool timeout 6000 s (ADR line 143). Fake ACP agent has no MCP client. Split into T1–T9.
- L3 (2026-12-10): T1 `f700111`. Independent verifier (item 2): S1, S2, S7 met, no blockers; auth probes (case, length, scheme, methods, paths, duplicate headers) all 401. Advisory: an authenticated request with a malformed target (`POST http://[`) gets no response and raises an unhandled rejection; fix and the verifier's regression tests folded into T2. T1 schema default replaced schemas without `type`; fix folded into T2. Scratch removed.
- L4 (2026-12-10, user): "PAra luego continuamos". T2 worker (session `ses_da0e3cd09ffeSto9zvZIkDb3IN`) asked to stop; its edits stay uncommitted in `src/tool-bridge.ts` and `src/tool-bridge.test.ts`. Resume: `git status` / `git diff --stat`, rerun `pnpm vitest run src/tool-bridge.test.ts` and `pnpm exec tsc --noEmit`, finish T2 (held calls, S5 timeouts, schema merge, malformed-URL 400, verifier tests), gate and commit, then T3–T9 one worker at a time, final Opus verify over `4e0367f..HEAD`.
- L5 (2026-12-10): T2 worker stopped with the implementation complete (held calls, `BRIDGE_SERVER_TIMEOUTS`, schema merge, 400 for a malformed target, verifier regressions). Last run 20/21: the disconnect test failed because undici keeps the pooled socket after `client.close()`; the test was rewritten to destroy a raw socket but NOT re-run. `tsc --noEmit` not run. Next: rerun both, gate, commit T2. Worker scratch removed.
