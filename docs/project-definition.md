# Project definition: opencode-grok-build

Living document built through a Socratic Q&A session. Each entry records the question asked and the answer given, followed by the conclusion drawn from it.

## Current definition (summary of Q1–Q17)

- **What:** an OpenCode model provider backed by the user's local Grok Build CLI (`grok agent stdio`, ACP), modeled on OpenCode's built-in Claude Agent provider.
- **Why:** use a Grok Build (formerly Cursor) subscription inside the user's customized OpenCode, with no API key. OpenCode's built-in xAI login covers SuperGrok / X Premium, not this plan.
- **Models:** every model the user's plan allows (Grok, Composer, Claude, GPT, Gemini…), discovered at runtime from Grok Build.
- **Tools:** preferred mode uses only OpenCode's tools (exposed to Grok via MCP). Fallback, if Grok's built-in tools cannot be disabled, uses Grok's tools.
- **Permissions:** OpenCode is the single approval point. Never `--always-approve`; unrelayable requests are denied.
- **MCPs and skills:** come from OpenCode (tools and instructions), as in Claude Agent.
- **Auth:** external `grok login` or guided sign-in from `/connect`; credentials always stay in Grok Build's store.
- **Distribution:** independent npm plugin `opencode-grok-build`, visible in `/connect` and `/models`.
- **MVP:** select a model and use it in OpenCode with working tools, on Windows.
- **Discarded:** the original brief (delegated agent, Opus orchestrator, native Grok environment).

**Technical questions, status after research (details in [ADR 0001](adr/0001-grok-build-as-opencode-provider.md)):**
1. Can Grok Build's built-in tools be disabled? **Yes in source**: inline `_meta.agentProfile` with a `tools` allowlist. Catch: MCP tools are always reached through `search_tool` / `use_tool`. To confirm in the spike.
2. Client-supplied `mcpServers` and held tool calls: `mcpServers` is accepted in `session/new`. Holding a call relies on the MCP handler waiting; to confirm in the spike.
3. Can a plugin register a provider, `/connect` methods and a custom language model? **Yes**: Claude Agent uses only the public `@opencode/plugin` context (`provider`, `integration`, `aisdk`, `session`, `storage`, `event`).
4. Auth contract: `x.ai/auth/get_url` returns `auth_url`, `mode`, `external_provider`; `x.ai/auth/submit_code` takes `{ code }`. The plan uses `grok login` through OpenCode's `command` method instead, so the plugin never handles codes or tokens.
5. Model list: `configOptions` → `model`; the full list of allowed models is still to be confirmed in the spike.
6. OpenCode's xAI OAuth with a legacy Cursor plan: not tested; assumed no.

## Q1. Problem

**Question:** What concrete problem do you have today with OpenCode that makes you want Grok Build inside OpenCode instead of using it separately in its own terminal?

**Answer:** "I have OpenCode configured the way I like, with MCPs, skills, and so on."

**Conclusion (draft):** The motivation is to keep the existing, customized OpenCode environment (MCP servers, skills, configuration) as the primary workspace instead of switching to a separate Grok Build terminal.

## Q2. Tool access during delegated tasks

**Question:** When OpenCode delegates a task, Grok Build runs with its own runtime and tools. Do you expect Grok Build to use your OpenCode MCPs and skills during that task, or is it enough that the orchestrator (Opus), which has them, stays inside OpenCode?

**Answer:** "Yes, I want it to use OpenCode MCPs and skills."

**Conclusion (draft):** Requirement: Grok Build must be able to use the user's OpenCode MCP servers and skills while executing a delegated task. Feasibility is not yet verified against Grok Build's ACP implementation.

**Open questions:**
- What exactly "using a skill" means for Grok Build (see Q3).
- Whether Grok Build accepts MCP servers supplied by the ACP client (to verify in research).

## Q3. Meaning of "using a skill"

**Question:** When you say Grok Build should "use a skill", do you want it to read the same `SKILL.md` instructions and follow them, or something else (for example invoking OpenCode tools)?

**Answer:** "Yes, the instructions."

**Conclusion (draft):** For Grok Build, "using a skill" means reading and following the instruction content of OpenCode `SKILL.md` files. It does not mean invoking OpenCode's own tools. MCP servers and skills are therefore two separate requirements:
- MCPs: tool access (mechanism to be defined).
- Skills: instruction content to be made available to Grok Build.

## Q4. Who selects skills per task

**Question:** Who should decide which skills Grok Build receives on each task: Opus, choosing them when delegating, or Grok Build itself, seeing the catalog and loading what it needs?

**Answer:** "Opus, when delegating."

**Conclusion (draft):** Skill selection is an orchestration decision owned by Opus. The delegation contract must let Opus name the skills for each task, and the adapter forwards only those. Grok Build does not receive the full skill catalog by default. This keeps the context-efficiency requirement and the rule that the adapter adds no orchestration layer of its own.

> **Superseded by Q5.** Q2–Q4 assumed a "delegated agent" model. Q5 changes the integration model, so their conclusions are kept only as history.

## Q5. Integration model (pivot)

**Question (from Q4 follow-up):** Should Grok Build always receive every configured OpenCode MCP, or should Opus also choose them per task?

**Answer:** "But we have to make it generic like Claude Agent; look at how it is built because we need something similar. What I want is to use Grok Build's models in OpenCode the way Claude Agent does."

**Research (2026-12-09):**
- OpenCode docs, Claude Agent: https://opencode.ai/docs/claude-agent/
- OpenCode spec: https://github.com/anomalyco/opencode/blob/dev/specs/v2/claude-agent-provider.md
- Implementation: `packages/core/src/plugin/provider/claude-agent/` in anomalyco/opencode (built into core, not a separate package).
- Community plugin equivalents exist (`@openchamber/opencode-claude`, `opencode-cli-enforcer`), so this shape can also ship as an OpenCode plugin.

How Claude Agent works, per that spec:
- It is a **model provider** (`claude-agent/<model>`), selected with `/connect` and `/models`. The model list comes from the external CLI.
- "Claude Code calls the model, and OpenCode does everything else."
- The external harness's built-in tools are turned off. OpenCode's tools are exposed to it through an MCP server; when the model calls a tool, the call is held, OpenCode runs it with its own permissions, and the result is sent back.
- OpenCode's history is the source of truth; switching models mid-session works.
- The harness gets its own system prompt plus OpenCode's agent prompt, `AGENTS.md`, skills and MCP instructions. Its own settings, MCPs, skills, hooks and memory are not loaded.
- One long-running process per OpenCode session, stopped after 5 minutes idle and resumed from the saved native session.
- Login stays in the external CLI; OpenCode never reads its credentials.

**Conclusion (draft):** The project is an OpenCode **model provider backed by the Grok Build harness**, not a delegated sub-agent. Consequences:
- MCPs and skills reach Grok through OpenCode itself (as tools and instructions), so the per-task selection from Q2–Q4 is no longer the adapter's concern.
- The "Opus orchestrates, Grok executes" architecture in the original brief no longer applies; any OpenCode agent can simply run on a Grok Build model.
- Feasibility depends on Grok Build letting a client disable its built-in tools and supply external tools (for example MCP servers in ACP `session/new`). Not yet verified.

## Q6. Original brief vs Claude Agent model

**Question:** The original brief asked to preserve Grok Build's native execution environment and permission system. The Claude Agent model turns both off and uses OpenCode's. Which one do you want?

**Answer:** "Forget the initial idea. I want to build something like Claude Agent but with Grok Build, to take advantage of its models."

**Decision:** The original brief (delegated agent, Opus orchestrator, native Grok tools and permissions) is **discarded**. The reference design is OpenCode's Claude Agent provider:
- Grok Build only runs the model turn.
- OpenCode owns tools, permissions, history, compaction, subagents, MCPs and skills.
- Grok Build's built-in tools are off; OpenCode's tools are the only ones it may use.

## Q7. Why go through Grok Build instead of the xAI provider

**Question:** Grok models can already be used in OpenCode through the xAI provider with an API key. What do you gain by going through Grok Build: using your Grok subscription instead of paying per API call, or something else?

**Answer:** "I don't have an API key. I have a subscription and I want to use it."

**Conclusion (draft):** The core value is **using a Grok subscription (no API key) inside OpenCode**, the same reason Claude Agent exists for Claude plans. Implications:
- Authentication stays entirely in the Grok Build CLI; the plugin never reads, stores or forwards credentials.
- Usage counts against the user's subscription limits; limit errors must surface as-is, without retries that route around them.
- Whether xAI's terms allow a subscription to be used through a third-party client driving Grok Build is not yet verified (see Q8).

## Q8. Is subscription use through a third-party client allowed?

**Question:** Have you seen anywhere that xAI allows a Grok subscription to be used from a third-party app driving Grok Build, or are we assuming it?

**Answer:** "No, go and check."

**Research (2026-12-09).** Tags: [V] vendor source, [C] secondary/community claim.

1. **Grok Build ACP is a documented integration path.** [V] `15-agent-mode.md`: agent mode is for "IDEs, SDKs, eval harnesses, and custom apps"; listed clients: Zed, Neovim, Emacs, marimo. Sign-in is handled by the `grok` CLI itself (`~/.grok/auth.json`). No text found that restricts ACP clients.
2. **OpenCode already has a subscription login for xAI.** [C, quoting x.ai/news/grok-opencode, May 21 2026] "Use your SuperGrok or X Premium subscription inside OpenCode": `/connect` → xAI → "xAI Grok OAuth (SuperGrok Subscription)", or a headless device-code option. Implemented in OpenCode core (`packages/core/src/plugin/provider/xai.ts`).
3. **Plans changed after that announcement.** [C] "The X Subscription" (announced Oct 12, 2026) merged Grok, Grok Build and X plans. One tracker (tokenplans.dev, 2026-09-28) records SuperGrok tiers as "locked to Grok Build's own surfaces: the interactive TUI, headless scripts and bots, and ACP in other apps". Hermes Agent and OpenClaw docs report that xAI may refuse OAuth API tokens for some tiers (HTTP 403).
4. **Usage pool.** [V-quoted, docs.grok.com] The paid-plan weekly pool is shared across Grok Build and Grok; "The Grok API is billed separately and doesn't draw from the pool."
5. xAI's consumer ToS could not be read (Cloudflare 403 reported by others); not verified here.

**Conclusion (draft):**
- Driving `grok agent` over ACP with the user's own login is the most clearly sanctioned path for subscription use from another app.
- **This project may be unnecessary** if OpenCode's built-in xAI subscription login works with the user's current plan. That must be tested before building anything (see Q9).

**Feasibility notes for the ACP route** ([V] `15-agent-mode.md`):
- `session/new` accepts `mcpServers`, so OpenCode tools could be exposed to Grok as an MCP server, as Claude Agent does.
- `_meta.systemPromptOverride` and `_meta.rules` exist for prompt control.
- `configOptions` expose `model` and `reasoning_effort` (maps to OpenCode model variants).
- Not yet verified: whether Grok Build's built-in tools can be turned off (possibly via `agentProfile`).

## Q9. Which subscription

**Question:** Can you try OpenCode's built-in `/connect` → xAI → "xAI Grok OAuth (SuperGrok Subscription)" with your account?

**Answer:** "I don't have a SuperGrok subscription, I have the Cursor subscription."

**Research (2026-12-09)** ([V] https://docs.grok.com/build/agents-window/models-and-pricing):
- Grok Build is the former Cursor product; its docs still link to `cursor.com`.
- Cursor plans (Hobby, Start, Pro, Pro+, Ultra, Teams Standard/Premium) are **legacy Grok Build plans**: "They keep working as they are, with two monthly usage pools (Included Models and Other Models) and on-demand usage."
- Grok Build serves Grok and Composer models and also third-party models (Anthropic, OpenAI, Google and others).
- OpenCode's built-in xAI OAuth targets SuperGrok / X Premium. Whether it accepts a legacy Cursor plan is not verified; assumed **not**.
- On this machine, `grok` is not installed and `~/.grok/auth.json` does not exist.

**Conclusion (draft):**
- The target user is a **Grok Build (formerly Cursor) subscriber** with no xAI API key and no SuperGrok plan.
- OpenCode's built-in xAI login does not cover this user, so the project is justified.
- The only sanctioned path is the user's own `grok` CLI login driven over ACP.
- Prerequisite for any test: install `grok` and sign in with the Cursor account.

## Q10. Which models the provider exposes

**Question:** When you pick a model from this provider in OpenCode, do you want only Grok Build's own models (Grok, Composer) or every model your plan offers, including Claude, GPT and Gemini?

**Answer:** "All the ones the plan offers."

**Conclusion (draft):**
- The provider exposes **every model the user's Grok Build plan allows**, not only xAI models.
- The model list must be **discovered at runtime from Grok Build** (for example the `model` entry in `configOptions` returned by ACP `session/new`), never hardcoded, as Claude Agent does with Claude Code's model list. Plans differ in which models they allow.
- Reasoning effort maps to OpenCode model variants through the `reasoning_effort` config option, only for models that support it.
- Billing for third-party models follows the user's plan (on legacy plans, the "Other Models" pool or on-demand usage). The plugin surfaces limit errors as-is.

## Q11. Minimum viable first version

**Question:** What is the minimum the first version must do for you to start using it day to day?

**Answer:** "Being able to select a model and use it in OpenCode."

**Conclusion (draft):** MVP = the Grok Build provider appears in OpenCode, its models can be selected, and a chat turn with the selected model works. What "use it" includes is refined in Q12.

## Q12. Does the MVP include tools?

**Question:** Must the first version already work on code with tools (read and edit files, run commands through OpenCode's tools), or is plain conversation enough to start?

**Answer:** "Yes, it must be functional and work with tools."

**Conclusion (draft):** The MVP includes **tool use through OpenCode's tools**. This is the hardest part of the Claude Agent design: OpenCode's tools are exposed to the harness (via MCP), each call is held while OpenCode runs it with its own permissions, and the result is returned to the harness. Plain chat alone does not satisfy the MVP.

## Q13. Fallback if Grok Build's built-in tools cannot be turned off

**Question:** If research shows Grok Build's own tools cannot be disabled, would you rather Grok use its own tools and permission system inside OpenCode, or drop the project until it allows it?

**Answer:** "Let it use its own tools; better that than dropping the project."

**Decision:**
- **Preferred mode:** OpenCode's tools only (Claude Agent model).
- **Accepted fallback:** Grok Build's native tools, if they cannot be disabled. The project continues either way.
- Fallback consequences to design for: two tool systems exist; OpenCode cannot run or replay those calls, so they are shown as results, not as OpenCode tool calls; switching models mid-session gets harder.

## Q14. Permissions in fallback mode

**Question (user asked how Claude Agent does it first):** In fallback mode, should Grok's ACP permission requests appear in OpenCode for approval, or should Grok run without asking?

**Reference** (Claude Agent spec): every tool call runs through OpenCode "including permission prompts"; the stated reason is "only one permission system"; any non-OpenCode tool is "refused without asking".

**Answer:** "Yes" (to relaying every Grok permission request through OpenCode's permission rules and prompts, without `--always-approve`).

**Decision:**
- In fallback mode, each ACP `session/request_permission` from Grok is relayed to OpenCode's permission system (rules plus prompts). OpenCode stays the single approval point.
- The plugin never starts Grok with `--always-approve` / `yoloMode` / `autoMode`.
- If a permission cannot be relayed, the request is denied, never auto-approved.

## Q15. Distribution

**Question:** Claude Agent lives in OpenCode core. Should this be an independent npm plugin, or would you propose it to OpenCode core if the plugin API falls short?

**Answer:** "An independent plugin for now, one that integrates with `/connect` in OpenCode like Claude Agent."

**Decision:**
- Ship as the independent npm package `opencode-grok-build` (name already reserved).
- The provider must appear in OpenCode's `/connect` flow and in `/models`, like Claude Agent.
- Core contribution is not ruled out for later, but is not a goal now.
- Evidence that this is possible from a plugin: [C] `@openchamber/opencode-claude` adds a provider selectable from OpenCode with a "Sign in with Claude Code CLI" option. To verify against the current OpenCode plugin API (provider registration and auth hooks).

## Q16. Sign-in flow

**Question:** Should sign-in always happen outside OpenCode (`grok login`, with `/connect` only checking it, like Claude Agent), or should `/connect` guide you through Grok's sign-in without leaving OpenCode?

**Answer:** "Both ways should be possible."

**Decision:**
- **Option A, external:** the user runs `grok login` in a terminal; `/connect` checks that Grok Build is signed in and records the choice.
- **Option B, in OpenCode:** `/connect` drives Grok Build's own sign-in through its ACP auth methods (`x.ai/auth/get_url`, `x.ai/auth/submit_code`, [V] `15-agent-mode.md`; exact contract to verify).
- In both, **credentials stay in Grok Build's own store** (`~/.grok/auth.json`). The plugin never reads, copies, stores or logs tokens, and never makes requests to xAI itself.

## Q17. Platforms

**Question:** Must the first version work on Windows, Linux and macOS at once, or is Windows first enough?

**Answer:** "Windows, and then the rest."

**Decision:**
- The MVP targets and is verified on **Windows**.
- Linux and macOS follow later. The code must not hardcode Windows-only paths or behavior, so the later port does not need a redesign.
