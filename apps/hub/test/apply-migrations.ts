import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { TEST_TOKEN } from "./constants.js";

const e = env as unknown as { DB: D1Database; TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] };
await applyD1Migrations(e.DB, e.TEST_MIGRATIONS);

// The agent most tests connect as: a panel token named "test-agent".
const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(TEST_TOKEN)))]
  .map((b) => b.toString(16).padStart(2, "0"))
  .join("");
await e.DB.prepare("INSERT OR IGNORE INTO seeker_tokens (id, name, token_hash, created_at, last_used_at) VALUES ('test-agent-token', 'test-agent', ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')")
  .bind(hash)
  .run();
