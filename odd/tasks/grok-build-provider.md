# Feature: grok-build-provider

Objective: OpenCode plugin that registers a `grok-build` model provider backed by the user's local `grok agent stdio` (ACP), modeled on OpenCode's Claude Agent. Branch: `feat/provider-scaffold` (one branch per slice). Delivery: `ask-on-risk`. Test runner: Vitest (`pnpm test`); full gate `pnpm check`.

## Specs

- S1. Design source: `docs/project-definition.md` (Q1–Q17) and `docs/adr/0001-grok-build-as-opencode-provider.md` (decisions D1–D6, spike results). Workers read both before editing.
- S2. Project scaffold: TypeScript strict, ESM, Node and Windows compatible, built to `dist/`, loadable by OpenCode as a plugin package (default export from `Plugin.define`, `exports["."]`).
- S3. Release and CI mirror `agent-radar`: "PAra el control de versiones release usaremos release please como en agent-radar" — pnpm, `ci.yml` running `pnpm check`, `release-please.yml` (googleapis/release-please-action@v4, `RELEASE_PLEASE_TOKEN`), `publish.yml` (npm trusted publishing on release).
- S4. Public interfaces for the provider: configuration, Grok process, ACP session, tool bridge and language model, as defined by ADR 0001.
- S5. Plugin registration (D1): `grok-build` provider in `/models`, `/connect` methods `external` and `command` (`grok login`), connection status, `aisdk` hook.
- S6. Process lifecycle (D2): one `grok agent stdio` per OpenCode session, idle stop, delete stop, Windows executable resolution and tree kill, never always-approve.
- S7. Tool bridge (D3): loopback MCP server with secret, inline `agentProfile` allowlist, held calls correlated with ACP `tool_call`, one call at a time.
- S8. Permissions (D3/D14): allow once for bridge tools only; deny everything else.
- S9. Streaming mapping: ACP `session/update` → AI SDK `LanguageModelV3` stream parts (text, reasoning, tool calls, finish, errors).
- S10. Documentation: README (install, configuration, troubleshooting, provider vs xAI provider difference), CONTRIBUTING.

## Tasks

| ID | Specs | Route | Status | Evidence |
|----|-------|-------|--------|----------|
| T1 | S2, S3 | inline | done | RED: `src/index.test.ts` failed (no module); GREEN: `pnpm check` passed; `dist/index.js` imports under Node; `pnpm pack --dry-run` ships `dist`, README, LICENSE |
| T2 | S4, S5 | inline | done | RED: 4 suites failing (missing modules, empty registrations); GREEN: `pnpm check` 18/18; `dist/index.js` imports under Node |
| T3 | S6 | inline | done (#3) | RED: `src/process.test.ts` failed (no module); GREEN: `pnpm check` 38/38, process suite 3× green on Windows |
| T4 | S9 | inline | pending | |
| T5 | S7, S8 | inline | pending | |
| T6 | S10 | inline | pending | |

Route evidence: no Writer trigger holds (units are sequential and depend on each other; the user asked not to delegate on 2026-12-09).

## Log

- L1 (2026-12-09, user, original brief, abridged here; full text in the conversation): "Project: opencode-grok-build … Build an OpenCode plugin that integrates Grok Build as a first-class external coding agent." Superseded by L2.
- L2 (2026-12-09, user): "Nada olvidate de la idea inicial quiero hacer como un claude agent pero con grok build para aprovechar sus modelos".
- L3 (2026-12-09, user): "No delegues nada".
- L4 (2026-12-09, user): "PAra el control de versiones release usaremos release please como en agent-radar".
- L5 (2026-12-09): ADR 0001 accepted after spike (steps 1–4 passed on Windows, grok 1.0.106). Next: T1 scaffold.
- L6 (2026-12-09): T1 done. Switched npm → pnpm 12.21.0 to mirror agent-radar. CI matrix runs Windows and Ubuntu. `pnpm-workspace.yaml` keeps pnpm's `minimumReleaseAgeExclude` for the fresh `@opencode/*` and ACP SDK releases. Release needs repo secret `RELEASE_PLEASE_TOKEN` and npm trusted publishing configured for this repo (user action). Next: T2 interfaces and plugin registration.
- L7 (2026-12-09): T2 done. Public surface: provider `grok-build` (package `aisdk:opencode-grok-build`), `/connect` methods `grok-login` (external) and `grok-login-command` (`[command, "login"]`), options `command` / `idleTimeoutMs` / `startupTimeoutMs`, env `OPENCODE_GROK_PATH`, variants `settings.reasoningEffort`. `StepRunner` is the seam T3–T5 implement; until then `doStream` throws `NotImplementedError`. Assumption to verify in OpenCode at runtime: setting `event.sdk` in the `sdk` hook stops OpenCode from importing `opencode-grok-build` as an AI SDK package (Claude Agent relies on the same). Risk: none. Next: T3 process lifecycle.
- L8 (2026-12-09): Native review of slice `144461e..660b017` (lenses risk, resilience, reliability; user granted consent): **approved**, acknowledged, authority burned (lineage `review-e9ab54c26924d4db`). No blockers. Non-blocking follow-ups: pin npm in `publish.yml` (R1), pin actions by SHA (R1), drop `minimumReleaseAgeExclude` later (R1), document `command` trust boundary (R1), explicit `allowOnly: false` (R3), smoke-import `dist` in `check` (R3), direct `GrokBuildLanguageModel` tests (R3), `parseCatalog` all-or-nothing behavior (R3), publish post-verification (R4), do not release while `doStream` is a stub (R4). Reviewed boundary is now `660b017`.
- L9 (2026-12-09, user): "Aplicala". Applied the cheap follow-ups: npm pinned to 12.2.3 in `publish.yml`; `vitest.config.ts` with `allowOnly: false` (checked: a stray `it.only` fails locally without `CI`); `pnpm smoke` imports the package by name from `dist` and runs inside `pnpm check` (checked: fails without `dist`); `src/language-model.test.ts` covers delegation and the not-implemented paths (tests added to existing behavior, no RED possible). `pnpm check`: 22/22. Still open: actions pinned by SHA, `minimumReleaseAgeExclude` cleanup, `command` trust boundary docs (T3), `parseCatalog` all-or-nothing, publish post-verification.
- L10 (2026-12-09): Native review of `d4812c6` (lenses risk, reliability; consent granted): **approved**, acknowledged, authority burned (lineage `review-92658ce63c03b751`). Non-blocking: npm pinned by version not integrity (R1); doStream rejection propagation untested (R3). Reviewed boundary is now `d4812c6`. Next: T3 process lifecycle.
- L11 (2026-12-09, user): "Si crea la PR y habría que dividir el trabajo en issues atomicas con su s labels y milestones si tenemos ya el proyecto definido". Then "Adelante" on the plan. Created labels (`chore`, `size:exception`, `area: *`), milestones `v0.1.0 - MVP on Windows` (#1) and `v0.2.0 - Cross-platform and history` (#2), issues #1–#19, and stacked PRs #20 (`build/scaffold` → `main`, closes #1) and #21 (`feat/provider-scaffold` → `build/scaffold`, closes #2, `size:exception`). Chain strategy: stacked PRs to main. From here, GitHub issues are the task list; this document keeps specs and the log. Task to issue map: T3 → #3, T4 → #4 and #6, T5 → #7 and #8, T6 → #12; plus #5, #9, #10, #11, #13 in v0.1.0. Pending: branch protection on `main` once the first CI run reports check names.
- L12 (2026-12-09, user): "Tenemos que hacer esta issue https://github.com/JSisques/opencode-grok-build/issues/3". Branch `feat/process-lifecycle` from `origin/main`. Added `src/process.ts`: `resolveLaunch` (Windows `PATH`/`PATHEXT` search, `.cmd`/`.bat` through `cmd.exe /d /s /c`, refuses paths with `"` or `%`), `GrokProcess` (leases instead of a busy flag, so a held tool call or permission prompt keeps a lease and is not idle; `signal` aborts with `ProcessStoppedError` or `ProcessExitedError` + stderr tail; tree kill with `taskkill /T /F` on Windows and process-group SIGTERM→SIGKILL on POSIX), `SessionProcesses` (one process per session, concurrent first turns share one start, `startupTimeoutMs` bounds spawn + `ready`), `stopDeletedSessions` (`session.deleted` subscription). Plugin returns a cleanup that stops all processes. `ready` is a placeholder until ACP `initialize` (#4). README documents options and the `command` trust boundary. Risk: item 4 (timers and async ordering around start, exit and stop). POSIX tree kill is covered only by the Ubuntu CI job.
- L13 (2026-12-09): Independent verifier on `3f0c68c`: blocker B1 (a turn arriving during an idle stop or within the 200 ms stderr grace after a crash was leased the dying process). Correction `6517438`: `GrokProcess.usable` + `acquire` starts a fresh process; also fixed F1 (sync throw in `ready` leaked the process), F2 (stderr grace timer now ref'd), F3 (POSIX SIGKILL to the group even after grok exits), F4 (persistent child `error` listener, stdin EPIPE swallowed), F5 (`taskkill` from `%SystemRoot%\System32`). Verifier probes are regression tests (RED 4 failing → GREEN). `pnpm check` 43/43. Recheck: B1 fixed, no regression. Open follow-ups: F6 (`!` in a `.cmd` path under delayed expansion), POSIX SIGKILL to a reused pgid within 2 s (unlikely; a `kill(-pid, 0)` check would not prevent it).
