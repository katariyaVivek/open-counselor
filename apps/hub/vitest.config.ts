import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

import { TEST_PANEL_TOKEN, TEST_RUNNER_TOKEN, TEST_TOKEN } from "./test/constants.js";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc", environment: "test" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            ENABLE_MOCK_COUNSELORS: "true",
            SEEKER_TOKENS: JSON.stringify({ [TEST_TOKEN]: "test-agent" }),
            PANEL_TOKEN: TEST_PANEL_TOKEN,
            RUNNER_TOKENS: JSON.stringify({ [TEST_RUNNER_TOKEN]: "test-runner" }),
            RUNNER_WAIT_MS: "500",
            KEYS_SECRET: "test-keys-secret-0123456789abcdef0123456789",
          },
        },
      }),
    ],
    test: { setupFiles: ["./test/apply-migrations.ts"] },
  };
});
