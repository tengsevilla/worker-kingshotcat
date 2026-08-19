import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // Each suite makes its own temp directory, so files can run in parallel —
    // the fileParallelism: false that guarded the shared test database is gone
    // along with the database.
  },
});
