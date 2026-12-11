# opencode-grok-build

OpenCode plugin that integrates [Grok Build](https://github.com/xai-org/grok-build) as an external coding agent through the [Agent Client Protocol (ACP)](https://agentclientprotocol.com/).

> **Status: work in progress.** Version `0.0.0` is a placeholder release with no functionality. Do not install it yet.

## Configuration

| Option | Default | Description |
|--------|---------|-------------|
| `command` | `grok` (or `OPENCODE_GROK_PATH`) | Grok Build executable: a name on `PATH` or a full path. On Windows, `.exe`, `.cmd` and `.bat` are found through `PATHEXT`. |
| `idleTimeoutMs` | `300000` | A session's `grok` process stops after this long without work. Waiting on an OpenCode tool or permission prompt is not idle time. |
| `startupTimeoutMs` | `30000` | How long `grok agent stdio` may take to start before the turn fails. |

The plugin runs one `grok agent --no-leader stdio` process per OpenCode session. It is started on the session's first turn, reused for later turns, stopped when idle or when the session is deleted, and restarted on the next turn if it exits unexpectedly. It is never started with `--always-approve`.

The model list comes from Grok Build, never from the plugin: each `grok` process reports the models your plan offers when it starts and whenever they change (`_x.ai/models/update`). The plugin saves that list in OpenCode's plugin storage and reloads the provider when it changes, so `/models` works without starting `grok`. If no list is saved yet and Grok Build is connected, the plugin starts `grok agent stdio` once in the background to read it; that probe opens no session and sends no prompt.

Each OpenCode session maps to one Grok Build session. The plugin opens it with an agent profile that keeps only OpenCode's tools (`mcp__opencode__*`) and stops Grok Build from loading `AGENTS.md` a second time; it never turns on `yoloMode` or `autoMode`. The selected model and the variant's reasoning effort are applied to that session. When the `grok` process restarts, the plugin resumes the same Grok Build session with `session/load`, and opens a new one if Grok Build can no longer load it. The plugin logs Grok Build session IDs to stderr, never prompts, tool payloads or credentials.

### OpenCode tools

Grok Build uses OpenCode's tools, not its own. Each `grok` process gets a tool bridge: an MCP server named `opencode` that listens on `127.0.0.1` only, on a random port, and accepts only requests carrying a bearer secret generated for that process. The plugin passes it to Grok Build when it opens or resumes the session, and closes it when the process stops.

The bridge lists the tools OpenCode offers for the current step. When Grok Build calls one, the bridge holds the call: the step ends with that tool call, OpenCode runs the tool with its own permissions, and the next step sends the result back to Grok Build, which continues the same turn. Calls are handled one at a time. A held call has no time limit on the plugin's side (Grok Build's own MCP tool timeout defaults to 6000 s), and it keeps the `grok` process from stopping as idle. If OpenCode's next step brings no result for the held call, for example because you sent a new message instead, Grok Build gets a "cancelled" error for that call, its turn is cancelled, and your new message starts a new turn.

Stopping a turn in OpenCode while Grok Build is replying sends ACP `session/cancel` to Grok Build, and any held tool call is answered with a "cancelled" error. If you stop while an OpenCode tool is running, the held call is cancelled when you send your next message. The turn ends as cancelled and is never retried. Your next message waits until Grok Build has ended the cancelled turn, so none of its late output reaches the new one. If Grok Build has not ended it within 10 seconds, the plugin stops that session's `grok` process; the next message starts a new process and resumes the same Grok session.

OpenCode is the only place you approve tools. Grok Build asks the plugin for permission before each bridge tool call; the plugin answers "allow once" when the bridge lists that tool for the current step, because OpenCode applies your permission rules and prompts when it runs the tool. Every other permission request is denied: answered "reject once", or cancelled when Grok Build offers no reject option or the request's options cannot be read. The plugin never answers "always allow".

### Security: `command` runs an executable you choose

`command` and `OPENCODE_GROK_PATH` name a program that OpenCode will run with your user's permissions, in every session that uses a Grok Build model. Only point them at a Grok Build install you trust, and treat a project or shared config that sets them like any other script you would run.

## License

MIT
