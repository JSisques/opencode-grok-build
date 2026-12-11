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
| T2 | S3, S5 | `src/tool-bridge.ts`, `src/tool-bridge.test.ts` | item 4 (held requests) | delegated, finished inline | done (disconnect test RED → GREEN 21/21, 3 runs) | `fc8103a` |
| T3 | S4 | `src/tool-matcher.ts`, `src/tool-matcher.test.ts` | none | inline | done (RED module missing → GREEN 8/8) | `b7fcb11` |
| T4 | S3 | `src/prompt.ts`, `src/prompt.test.ts` | none | inline | done (RED 5 failing → GREEN 9/9) | `f457173` |
| T5 | S6 | `src/testing/fake-acp-grok.mjs`, `src/acp.test.ts` | none | inline | done (RED 2 failing → GREEN 16/16) | `9fe18f9` |
| T6 | S1 | `src/acp.ts`, `src/acp.test.ts`, `src/index.ts` | item 4 (bridge lifetime with the process) | inline | done (RED 4 failing → GREEN 20/20; suite 154/154) | `04a8dab` |
| T7 | S2, S3, S4, S6 | `src/step-runner.ts`, `src/step-runner.tool-bridge.test.ts` | item 4 (turn spans steps) | inline | done (RED 5/5 → GREEN; runner suites 51/51 ×3; `pnpm check` 159/159) | `dbd753f` |
| T8 | S3, A4 | `src/step-runner.ts`, `src/step-runner.tool-bridge.test.ts` | item 4 | inline (same restructure as T7) | done | `dbd753f` |
| T9 | S1–S5 | `README.md` | none | inline | done (readback) | see Log L7 |

Route evidence: full delegation mode for T1–T2 (L1); from L6 the user asked to continue without delegating, so T2's finish and T3–T9 ran inline.

## Log

- L1 (2026-12-10, user): "# Full Delegation Mode\n\nInput: https://github.com/JSisques/opencode-grok-build/issues/7" (full-delegation instructions in the conversation).
- L2 (2026-12-10): Explore (Engram `architecture/tool-bridge-issue-7`): no bridge code exists; `OpenOptions.mcpServers` is forwarded to `session/new`/`session/load` (src/acp.ts:104-171) but `AcpStepRunner` passes none (src/step-runner.ts:64); stream mapper drops `tool_call` updates (src/stream-mapping.ts:40-43); `toAcpPrompt` throws on tool-result-only prompts (src/prompt.ts:10-19); `GrokProcess.lease()` is meant to be held by held tool calls (src/process.ts:195-209); `@modelcontextprotocol/sdk` ^1.32.2 already a dependency; Node `http.Server.requestTimeout` defaults to 300 s (must be disabled for S5); MCP SDK client request timeout 60 s (client side only); Grok's MCP tool timeout 6000 s (ADR line 143). Fake ACP agent has no MCP client. Split into T1–T9.
- L3 (2026-12-10): T1 `f700111`. Independent verifier (item 2): S1, S2, S7 met, no blockers; auth probes (case, length, scheme, methods, paths, duplicate headers) all 401. Advisory: an authenticated request with a malformed target (`POST http://[`) gets no response and raises an unhandled rejection; fix and the verifier's regression tests folded into T2. T1 schema default replaced schemas without `type`; fix folded into T2. Scratch removed.
- L4 (2026-12-10, user): "PAra luego continuamos". T2 worker (session `ses_da0e3cd09ffeSto9zvZIkDb3IN`) asked to stop; its edits stay uncommitted in `src/tool-bridge.ts` and `src/tool-bridge.test.ts`. Resume: `git status` / `git diff --stat`, rerun `pnpm vitest run src/tool-bridge.test.ts` and `pnpm exec tsc --noEmit`, finish T2 (held calls, S5 timeouts, schema merge, malformed-URL 400, verifier tests), gate and commit, then T3–T9 one worker at a time, final Opus verify over `4e0367f..HEAD`.
- L5 (2026-12-10): T2 worker stopped with the implementation complete (held calls, `BRIDGE_SERVER_TIMEOUTS`, schema merge, 400 for a malformed target, verifier regressions). Last run 20/21: the disconnect test failed because undici keeps the pooled socket after `client.close()`; the test was rewritten to destroy a raw socket but NOT re-run. `tsc --noEmit` not run. Next: rerun both, gate, commit T2. Worker scratch removed.
- L6 (2026-12-11, user): "Sigue pero sin delegar". Supersedes L1's delegation for the rest of this issue: work inline.
- L7 (2026-12-11): T2 root cause: the disconnect listener was on `req` `close`, which Node emits once the body is read, before the call is held; moved to `res` `close` (`fc8103a`). T3 matcher strips `opencode__`/`mcp__opencode__` (A1) and drops older unmatched ACP calls when a later one matches by name. T4 `trailingToolResults` + `toCallToolResult` (text/json, errors and denials as `isError`, images kept, other file parts noted). T5 fake "tool" mode calls the bridge with Grok's 6000 s client timeout; cancel aborts the held call. T6 `connectAgent({ startBridge })`: bridge started before `initialize`, closed on process exit or failed `initialize`, passed first in `session/new`/`session/load`. T7/T8 `AcpStepRunner` keeps a `Turn` across steps: a matched call ends the step with `tool-call` + finish `tool-calls` (A2, A3); the next step with that `toolCallId`'s result resumes the same prompt; any other step answers the held call with "OpenCode did not return a result for this tool call", sends `session/cancel`, and queues behind it (A4). Updates between steps are buffered and replayed. T9 README section "OpenCode tools". Known gaps: (a) the issue #8 permission policy is still deny-all, so real Grok's `use_tool` permission request is refused until #8; (b) if the process dies while a call is held, the next step (tool results only) fails with "No user text in prompt"; (c) if OpenCode never sends another step (user stops during the tool run), the held prompt keeps the lease until the session's next message, deletion or plugin unload; (d) multi-minute holds proven by settings and a 1.5 s hold, not by a real multi-minute run against Grok.
- L8 (2026-12-11, user): "VErifica". Independent verifier over `4e0367f..8a51c89`: `pnpm check` 159/159; S1, S2, S4, S5 (by settings), S6, S7 met; S3 met on the normal path. Blocker: an MCP call waiting in the matcher for its ACP `tool_call` was never answered when the turn ended (consumer cancel, prompt end, or after abandon), so the bridge's single slot stayed taken for the process ("Only one tool call at a time" for every later call). Correction `7d497f9`: `ToolCallMatcher.takeWaiting()`, `Turn.answerPendingCalls()` from `endTurn`/`abandon`, `onBridgeCall` answers at once when no step reads the turn, and a waiting call whose client went away is dropped instead of matched (advisory). Verifier probes P1–P5 committed as `src/step-runner.tool-bridge.probes.test.ts` (P2's assertion fixed; P6 already covered by `tool-bridge.test.ts`). RED P1–P3 → GREEN; `pnpm check` 166/166. Recheck: blocker fixed, no regression. Open follow-ups (not blockers): a dropped aborted call leaves its ACP ID in the matcher, so a later call to the same tool can pair with the stale ID (wrong `toolCallId` shown to OpenCode, A2); another `doStream` on the same session during a hold (e.g. title/summary requests, see #27) abandons the held call; if Grok's MCP request drops during a hold and the prompt then ends, the final text in the backlog is discarded and the next step fails with "No user text in prompt" (wider form of gap b). Scratch removed.
- L9 (2026-12-11, user): "Crea la pr", then chose "One PR, size:exception". #28 (#6) was squash-merged as `a91fff4`, whose tree equals `4e0367f`, so the branch was rebased with `git rebase --onto origin/main 4e0367f` (content diff against the pre-rebase tip empty; backup ref `backup/tool-bridge-pre-rebase`). Commit hashes above are pre-rebase; new ones: T1 `e0d92b9`, T2 `94fc30a`, T3 `03a79b0`, T4 `871936f`, T5 `3e50f04`, T6 `c706577`, T7+T8 `3be4626`, T9 `c00f7e0`, correction `a9d5a9f`, L8 log `52e261d`.
