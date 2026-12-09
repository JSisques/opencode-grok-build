import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // A stray `.only` must fail the run everywhere, not only where CI=true.
    allowOnly: false,
  },
});
