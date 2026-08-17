import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // The poller and loop suites share one real MySQL database and each rebuilds
    // its schema in beforeAll. Run test files one at a time so they cannot drop
    // the database out from under each other. The suite is a few seconds long;
    // there is nothing to gain from parallelism here.
    fileParallelism: false,
  },
});
