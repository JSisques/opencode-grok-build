import { Plugin } from "@opencode/plugin";

export const PLUGIN_ID = "opencode-grok-build";

// Provider registration (ADR 0001, D1) is added in the next task.
export default Plugin.define({
  id: PLUGIN_ID,
  setup: () => {},
});
