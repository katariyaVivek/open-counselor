// Checks that back claims the hub makes about itself: what reaches a counselor
// and the ledger when a case carries credentials, that token comparison works
// in the Workers runtime, and that daily caps hold under parallel requests.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { safeEqual } from "../src/auth.js";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createSeekerToken, setLimits } from "../src/limits.js";
import { MAX_REGISTRATIONS_PER_DAY } from "../src/oauth.js";
import { TEST_RUNNER_TOKEN } from "./constants.js";
import { BASE, connectRunner, hub, kase, mcp, panel } from "./helpers.js";

const db = (env as unknown as { DB: D1Database }).DB;

// Synthetic credentials, assembled at runtime so no literal looks like a real one.
const fill = (n: number) => "Ab3dE5gH7jK9mN1pQ".repeat(8).slice(0, n);
const SECRETS = {
  aws_assigned: fill(40),
  stripe: ["sk", "live", fill(24)].join("_"),
  npm: ["npm", fill(36)].join("_"),
  github: ["ghp", fill(36)].join("_"),
  url_password: `Zq9${fill(13)}`,
};

describe("the redaction boundary", () => {
  it("keeps credentials in a case and a follow-up from counselors and from every ledger table", async () => {
    const runner = await connectRunner(TEST_RUNNER_TOKEN);
    await runner.welcome;
    const p = await panel();
    await p.post("/panel/council/add", { source: "cli:codex", model: "fake-big", effort: "high", in_default: "1" });
    const client = await mcp();

    const evidence =
      `AWS_SECRET_ACCESS_KEY=${SECRETS.aws_assigned}\nstripe ${SECRETS.stripe}\nnpm ${SECRETS.npm}\n` +
      `DATABASE_URL=postgres://app:${SECRETS.url_password}@db.internal:5432/app`;
    const res = await client.callTool({ name: "convene", arguments: { ...kase, evidence, wait_seconds: 20 } });
    const s = res.structuredContent as { session_id: string; status: string };
    expect(s.status).toBe("done");
    const fu = await client.callTool({
      name: "follow_up",
      arguments: { session_id: s.session_id, evidence: `token=${SECRETS.github} and AWS_SECRET_ACCESS_KEY=${SECRETS.aws_assigned}`, notes: "From the logs.", wait_seconds: 20 },
    });
    expect(fu.isError).toBeFalsy();

    const sent = JSON.stringify(runner.turns.map((t) => t.messages));
    expect(runner.turns.length).toBeGreaterThanOrEqual(2);
    expect(sent).toContain("[REDACTED:");
    for (const value of Object.values(SECRETS)) expect(sent).not.toContain(value);

    const dump = async (sql: string) => JSON.stringify((await db.prepare(sql).all()).results);
    const stored = [
      await dump("SELECT title, brief_json, redactions FROM cases"),
      await dump("SELECT brief_json, redactions FROM follow_ups"),
      await dump("SELECT content FROM turns"),
      await dump("SELECT * FROM session_events"),
    ].join("\n");
    for (const value of Object.values(SECRETS)) expect(stored).not.toContain(value);
    runner.ws.close();
  });
});

describe("token comparison", () => {
  it("uses the Workers runtime's constant-time compare and tells tokens apart", async () => {
    expect(typeof (crypto.subtle as unknown as { timingSafeEqual?: unknown }).timingSafeEqual).toBe("function");
    expect(await safeEqual("a", "a")).toBe(true);
    expect(await safeEqual("a", "b")).toBe(false);
    expect(await safeEqual("a", "")).toBe(false);
    expect(await safeEqual("abcdef", "abcde")).toBe(false);
  });
});

describe("daily caps under parallel requests", () => {
  it("admits exactly up to the app registration cap", async () => {
    const now = new Date().toISOString();
    const seeded = MAX_REGISTRATIONS_PER_DAY - 1;
    await db.batch(
      Array.from({ length: seeded }, (_, i) =>
        db.prepare("INSERT INTO config_events (id, created_at, event, subject, detail) VALUES (?, ?, 'oauth_app_registered', ?, NULL)").bind(`seed-${i}`, now, `seed ${i}`),
      ),
    );
    const responses = await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        hub.fetch(
          new Request(`${BASE}/oauth/register`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ client_name: `race ${i}`, redirect_uris: ["https://app.example/cb"], token_endpoint_auth_method: "none" }),
          }),
        ),
      ),
    );
    const statuses = responses.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 429)).toHaveLength(29);
    const total = await db.prepare("SELECT COUNT(*) AS n FROM config_events WHERE event = 'oauth_app_registered'").first<number>("n");
    expect(total).toBe(MAX_REGISTRATIONS_PER_DAY);
  });

  it("starts one round when an agent with one round left convenes eight times at once", async () => {
    await setLimits(db, { roundsPerAgent: 1, roundsTotal: null, tokensPerDay: null });
    // A fresh agent, so earlier tests' rounds don't count.
    const { token } = await createSeekerToken(db, "racer");
    const client = new Client({ name: "racer", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
        fetch: (input, init) => hub.fetch(new Request(input, init)),
      }),
    );
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => client.callTool({ name: "convene", arguments: { ...kase, title: `race ${i}`, counselors: ["mock-a", "mock-b"], wait_seconds: 0 } })),
    );
    const started = (await db.prepare("SELECT COUNT(*) AS n FROM cases WHERE seeker = 'racer'").first<number>("n")) ?? 0;
    const refused = results.filter((r) => (r.content as Array<{ text: string }>).some((c) => c.text.includes("Daily limit reached"))).length;
    expect(started).toBe(1);
    expect(refused).toBe(7);
  });
});
