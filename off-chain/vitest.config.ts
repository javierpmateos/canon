import { defineConfig } from "vitest/config";

// Test files run one at a time: the devnet integration tests share one Yaci
// faucet, and two concurrent top-ups can spend the same faucet UTxO.
export default defineConfig({
  test: { fileParallelism: false },
});
