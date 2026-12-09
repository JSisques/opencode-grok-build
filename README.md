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

### Security: `command` runs an executable you choose

`command` and `OPENCODE_GROK_PATH` name a program that OpenCode will run with your user's permissions, in every session that uses a Grok Build model. Only point them at a Grok Build install you trust, and treat a project or shared config that sets them like any other script you would run.

## License

MIT
