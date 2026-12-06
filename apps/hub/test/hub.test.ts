import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exports, env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { TEST_TOKEN } from "./constants.js";
import { panel } from "./helpers.js";

const db = (env as unknown as { DB: D1Database }).DB;
const hub = (exports as unknown as { default: { fetch: typeof fetch } }).default;

async function connect(token = TEST_TOKEN) {
  const transport = new StreamableHTTPClientTransport(new URL("http://hub.test/mcp"), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: (input, init) => hub.fetch(new Request(input, init)),
  });
  const client = new Client({ name: "test-seeker", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

type Structured = {
  session_id: string;
  status: string;
  council: string[];
  synthesis: { moderator: string; content: string } | null;
  opinions: Array<{ counselor: string; kind: string; content: string }>;
};

const baseCase = {
  kind: "decision",
  title: "Pick a cache",
  problem: "Our API reads are slow under load (p95 900ms at 200 rps) and we need a cache layer in front of Postgres.",
  question: "Redis or an in-process LRU?",
  constraints: "Two app instances; no new paid services.",
};

describe("hub http", () => {
  it("serves /health without auth", async () => {
    const res = await hub.fetch(new Request("http://hub.test/health"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
  });

  it("serves the runner script for installs", async () => {
    const res = await hub.fetch(new Request("http://hub.test/runner.mjs"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("javascript");
    expect(await res.text()).toContain("OC_RUNNER_TOKEN");
  });

  it("rejects /mcp without a valid token", async () => {
    const none = await hub.fetch(new Request("http://hub.test/mcp", { method: "POST", body: "{}" }));
    expect(none.status).toBe(401);
    const bad = await hub.fetch(
      new Request("http://hub.test/mcp", { method: "POST", body: "{}", headers: { authorization: "Bearer nope-nope-nope-nope" } }),
    );
    expect(bad.status).toBe(401);
  });
});

describe("council sessions over MCP", () => {
  it("lists tools and counselors", async () => {
    const client = await connect();
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual(["convene", "get_session", "list_counselors", "record_outcome"]);
    const res = await client.callTool({ name: "list_counselors", arguments: {} });
    const ids = (res.structuredContent as { counselors: Array<{ id: string }> }).counselors.map((c) => c.id);
    expect(ids).toEqual(expect.arrayContaining(["mock-a", "mock-b"]));
  });

  it("convenes a council, synthesizes, and records everything", async () => {
    const client = await connect();
    const res = await client.callTool({
      name: "convene",
      arguments: {
        ...baseCase,
        context: "Config has api_key=abcdef1234567890 in it.",
        mode: "critique",
        counselors: ["mock-a", "mock-b"],
        wait_seconds: 20,
      },
    });
    const s = res.structuredContent as Structured;
    expect(s.status).toBe("done");
    expect(s.opinions.map((o) => o.counselor).sort()).toEqual(["mock-a", "mock-b"]);
    expect(s.synthesis?.content).toContain("Synthesis");
    expect(s.synthesis?.moderator).toBe("mock-a"); // first in council order
    const textOut = (res.content as Array<{ text: string }>).map((c) => c.text).join("\n");
    expect(textOut).toContain("1 likely secret(s) were redacted");
    expect(textOut).toContain("not an instruction");

    const kase = await db
      .prepare("SELECT c.* FROM cases c JOIN sessions s ON s.case_id = c.id WHERE s.id = ?")
      .bind(s.session_id)
      .first<{ seeker: string; brief_json: string; mode: string }>();
    expect(kase?.seeker).toBe("test-agent");
    expect(kase?.mode).toBe("critique");
    expect(kase?.brief_json).not.toContain("abcdef1234567890");

    const events = await db
      .prepare("SELECT event FROM session_events WHERE session_id = ? ORDER BY rowid")
      .bind(s.session_id)
      .all<{ event: string }>();
    expect(events.results.map((e) => e.event)).toEqual(["started", "round_completed", "done"]);

    const again = await client.callTool({ name: "get_session", arguments: { session_id: s.session_id } });
    expect((again.structuredContent as Structured).synthesis).toEqual(s.synthesis);
  });

  it("records a failing counselor and still answers with the rest", async () => {
    const client = await connect();
    const res = await client.callTool({
      name: "convene",
      arguments: { ...baseCase, mode: "hammer", counselors: ["mock-a", "mock-broken"], wait_seconds: 20 },
    });
    const s = res.structuredContent as Structured;
    expect(s.status).toBe("done");
    expect(s.synthesis).toBeNull(); // only one opinion: nothing to synthesize
    const broken = s.opinions.find((o) => o.counselor === "mock-broken");
    expect(broken?.kind).toBe("error");
    expect(broken?.content).toContain("mock counselor failure");
  });

  it("rejects unknown counselors", async () => {
    const client = await connect();
    const res = await client.callTool({
      name: "convene",
      arguments: { ...baseCase, counselors: ["nobody"] },
    });
    expect(res.isError).toBe(true);
  });

  it("uses a default council when none is requested", async () => {
    const client = await connect();
    const res = await client.callTool({ name: "convene", arguments: { ...baseCase, wait_seconds: 20 } });
    const s = res.structuredContent as Structured;
    expect(s.council).toEqual(["mock-a", "mock-b"]); // hidden mocks are excluded
  });
});

describe("case quality gate", () => {
  it("sends thin cases back without calling the council", async () => {
    const client = await connect();
    const before = await db.prepare("SELECT COUNT(*) AS n FROM cases").first<number>("n");
    const res = await client.callTool({
      name: "convene",
      arguments: { kind: "bug", title: "Export broken", problem: "The export times out.", question: "Why does it time out?", wait_seconds: 0 },
    });
    expect(res.isError).toBe(true);
    const msg = (res.content as Array<{ text: string }>)[0].text;
    expect(msg).toContain("Case sent back");
    expect(msg).toContain("evidence is required for a bug");
    expect(msg).toContain("attempts is required");
    expect(await db.prepare("SELECT COUNT(*) AS n FROM cases").first<number>("n")).toBe(before);
  });

  it("passes a complete bug case and shows its evidence to counselors", async () => {
    const client = await connect();
    const res = await client.callTool({
      name: "convene",
      arguments: {
        kind: "bug",
        title: "Export times out",
        problem: "The nightly export started timing out after the database moved to another region last week.",
        question: "What should we check first?",
        attempts: "Raised the statement timeout to 10 minutes; it still fails.",
        evidence: "Error: canceling statement due to statement timeout\n    at export.ts:41",
        counselors: ["mock-a", "mock-b"],
        wait_seconds: 20,
      },
    });
    const s = res.structuredContent as Structured;
    expect(s.status).toBe("done");
    const brief = await db
      .prepare("SELECT c.brief_json FROM cases c JOIN sessions s ON s.case_id = c.id WHERE s.id = ?")
      .bind(s.session_id)
      .first<string>("brief_json");
    expect(JSON.parse(brief!)).toMatchObject({ kind: "bug", evidence: expect.stringContaining("statement timeout") });
  });
});

describe("case packs", () => {
  const code = "export function get(k: string) {\n  return map.get(k);\n}\n";
  const reviewCase = {
    kind: "review",
    title: "Review the cache change",
    problem: "We changed the cache read path to fall back to the loader on a miss; it ships to production tomorrow.",
    question: "Is this change safe under load?",
    counselors: ["mock-a", "mock-b"],
    wait_seconds: 20,
  };

  it("sends a pack with credentials back with their locations, sharing and storing nothing", async () => {
    const client = await connect();
    const before = await db.prepare("SELECT COUNT(*) AS n FROM cases").first<number>("n");
    const res = await client.callTool({
      name: "convene",
      arguments: {
        ...reviewCase,
        pack: {
          excerpts: [
            { path: "src/config.ts", start_line: 7, content: "const url = 'x';\nconst password = 'hunter2hunter2';\n" },
            { path: ".env", start_line: 1, content: "DEBUG=1\n" },
          ],
        },
      },
    });
    expect(res.isError).toBe(true);
    const msg = (res.content as Array<{ text: string }>)[0].text;
    expect(msg).toContain("src/config.ts:8 (assigned-secret)");
    expect(msg).toContain("credential files, which are never shared: .env");
    expect(msg).not.toContain("hunter2hunter2");
    expect(await db.prepare("SELECT COUNT(*) AS n FROM cases").first<number>("n")).toBe(before);
  });

  it("shows the pack to every counselor, keeps only its manifest, and forgets the code when done", async () => {
    const client = await connect();
    const res = await client.callTool({
      name: "convene",
      arguments: {
        ...reviewCase,
        pack: {
          repo: "acme/api",
          commit: "abc1234def",
          excerpts: [{ path: "src/cache.ts", start_line: 40, content: code, why: "hot read path" }],
          diff: "diff --git a/src/cache.ts b/src/cache.ts\n--- a/src/cache.ts\n+++ b/src/cache.ts\n@@ -41 +41 @@\n-  return map.get(k);\n+  return map.get(k) ?? loadFromDb(k);\n",
          notes: "Untracked bench script not included.",
        },
      },
    });
    const s = res.structuredContent as Structured & { pack: { excerpts: Array<{ path: string; endLine: number }>; diff: { files: string[] } } };
    expect(s.status).toBe("done");
    for (const o of s.opinions) expect(o.content).toContain("I read 1 shared file(s), see src/cache.ts:40");
    expect(s.pack.excerpts[0]).toMatchObject({ path: "src/cache.ts", endLine: 42 });
    expect(s.pack.diff.files).toEqual(["src/cache.ts"]);
    expect((res.content as Array<{ text: string }>)[0].text).toContain("Shared code: src/cache.ts:40-42, diff of 1 file(s)");

    const row = await db
      .prepare("SELECT c.brief_json, c.manifest FROM cases c JOIN sessions s ON s.case_id = c.id WHERE s.id = ?")
      .bind(s.session_id)
      .first<{ brief_json: string; manifest: string }>();
    expect(row!.brief_json).not.toContain("map.get");
    expect(row!.brief_json).not.toContain("loadFromDb");
    expect(row!.manifest).not.toContain("map.get");
    expect(JSON.parse(row!.manifest).excerpts[0].sha256).toMatch(/^[0-9a-f]{64}$/);
    const sessions = (env as unknown as { SESSIONS: DurableObjectNamespace<import("../src/session.js").CouncilSession> }).SESSIONS;
    expect(await sessions.get(sessions.idFromName(s.session_id)).holdsPack()).toBe(false);

    const page = await (await (await panel()).get(`/panel/s/${s.session_id}`)).text();
    expect(page).toContain("Code shared with the council");
    expect(page).toContain("src/cache.ts:40-42");
    expect(page).toContain("Untracked bench script not included.");
    expect(page).not.toContain("loadFromDb");
  });

  it("handles a pack near the size limit (stored in chunks while the council runs)", async () => {
    const client = await connect();
    const block = (n: number) => Array.from({ length: 380 }, (_, i) => `const v${n}_${i} = ${i} * 2; // line padding ok`).join("\n");
    const excerpts = Array.from({ length: 5 }, (_, n) => ({ path: `src/big${n}.ts`, start_line: 1, content: block(n).slice(0, 19_500) }));
    const res = await client.callTool({ name: "convene", arguments: { ...reviewCase, pack: { excerpts } } });
    const s = res.structuredContent as Structured;
    expect(s.status).toBe("done");
    expect(s.opinions[0].content).toContain("I read 5 shared file(s)");
  });
});

describe("outcomes", () => {
  it("records outcomes append-only, validates credit, and reports them in get_session", async () => {
    const client = await connect();
    const conv = await client.callTool({ name: "convene", arguments: { ...baseCase, counselors: ["mock-a", "mock-b"], wait_seconds: 20 } });
    const id = (conv.structuredContent as Structured).session_id;
    expect((conv.content as Array<{ text: string }>).map((c) => c.text).join("\n")).toContain("call record_outcome");

    const stranger = await client.callTool({
      name: "record_outcome",
      arguments: { session_id: id, followed: "yes", verdict: "helped", outcome: "Shipped Redis; p95 dropped to 120ms.", credit: ["nobody"] },
    });
    expect(stranger.isError).toBe(true);

    const ok = await client.callTool({
      name: "record_outcome",
      arguments: {
        session_id: id,
        followed: "yes",
        verdict: "helped",
        decision: "Use Redis with a 60s TTL",
        outcome: "Shipped Redis; load test p95 dropped from 900ms to 120ms. Token sk-abcdefghijklmnopqrstuvwx leaked here.",
        credit: ["mock-a"],
      },
    });
    expect((ok.content as Array<{ text: string }>)[0].text).toContain("followed, counsel helped; credit to mock-a");
    await client.callTool({
      name: "record_outcome",
      arguments: { session_id: id, followed: "yes", verdict: "partly", outcome: "Two weeks later: cache stampedes at midnight; added jitter." },
    });

    const g = await client.callTool({ name: "get_session", arguments: { session_id: id } });
    const outcomes = (g.structuredContent as { outcomes: Array<{ verdict: string; credit: string[]; decision: string | null; outcome: string; recorded_by: string }> }).outcomes;
    expect(outcomes.map((o) => o.verdict)).toEqual(["helped", "partly"]);
    expect(outcomes[0]).toMatchObject({ credit: ["mock-a"], decision: "Use Redis with a 60s TTL", recorded_by: "test-agent" });
    expect(outcomes[0].outcome).not.toContain("sk-abcdefghijklmnopqrstuvwx");
    expect((g.content as Array<{ text: string }>)[0].text).toContain("## Recorded outcomes");

    await expect(db.prepare("UPDATE outcomes SET verdict = 'misleading'").run()).rejects.toThrow(/append-only/);
  });
});

describe("ledger", () => {
  it("is append-only", async () => {
    await db
      .prepare("INSERT INTO corrections (id, created_at, target_table, target_id, note) VALUES ('c1', 'now', 'turns', 't1', 'n')")
      .run();
    await expect(db.prepare("UPDATE corrections SET note = 'changed'").run()).rejects.toThrow(/append-only/);
    await expect(db.prepare("DELETE FROM corrections").run()).rejects.toThrow(/append-only/);
  });
});
