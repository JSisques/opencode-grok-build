// Imports the built package the way OpenCode does, so a broken `exports` map or ESM output fails `pnpm check`.
import plugin from "opencode-grok-build";

if (plugin?.id !== "opencode-grok-build" || typeof plugin.setup !== "function") {
  console.error("dist smoke test failed: default export is not the opencode-grok-build plugin");
  process.exit(1);
}
console.log(`dist smoke test passed: ${plugin.id}`);
