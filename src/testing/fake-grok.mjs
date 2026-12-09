// Test-only stand-in for `grok agent --no-leader stdio`. FAKE_GROK_MODE selects the behavior:
// - (unset): print one JSON line with its arguments and pid, then stay alive;
// - "grandchild": same, after starting a child process that also stays alive (to test tree kill);
// - "crash": print the line, write to stderr and exit with code 3;
// - "silent": print nothing and stay alive (never becomes ready).
import { spawn } from "node:child_process";

const mode = process.env.FAKE_GROK_MODE ?? "";
const keepAlive = () => setInterval(() => {}, 60_000);

if (mode === "silent") {
  keepAlive();
} else {
  const line = { args: process.argv.slice(2), pid: process.pid };
  if (mode === "grandchild") {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" });
    line.grandchild = child.pid;
  }
  process.stdout.write(`${JSON.stringify(line)}\n`);
  if (mode === "crash") {
    process.stderr.write("fatal: boom\n");
    setTimeout(() => process.exit(3), 50);
  } else {
    keepAlive();
  }
}
