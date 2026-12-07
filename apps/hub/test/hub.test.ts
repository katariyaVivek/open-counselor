import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exports, env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { TEST_TOKEN } from "./constants.js";
import { panel } from "./helpers.js";
import { PACK_TTL_MS, type CouncilSession } from "../src/session.js";
import { bottomLine, parseQuery, snippet } from "../src/search.js";

const db = (env as unknown as { DB: D1Database }).DB;
const sessionStub = (id: string) => {
  const ns = (env as unknown as { SESSIONS: DurableObjectNamespace<CouncilSession> }).SESSIONS;
  return ns.get(ns.idFromName(id));
};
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
    expect(tools).toEqual(["convene", "follow_up", "get_hearing", "get_session", "list_counselors", "open_hearing", "record_outcome", "report_compliance", "search_records", "testify"]);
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
    const done = again.structuredContent as { next_call: unknown; progress: { answered: number; total: number } };
    expect(done.next_call).toBeNull(); // nothing to wait for
    expect(done.progress).toEqual({ answered: 2, total: 2 });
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
    // Every issue at once, by field, plus a fill-in template for the kind.
    const sc = res.structuredContent as { sent_back: boolean; issues: Array<{ field: string }>; template: Record<string, string> };
    expect(sc.sent_back).toBe(true);
    expect(sc.issues.map((i) => i.field).sort()).toEqual(["attempts", "evidence", "problem"]);
    expect(Object.keys(sc.template)).toEqual(expect.arrayContaining(["kind", "title", "problem", "attempts", "evidence", "question"]));
    expect(msg).toContain("Fields a bug case needs");
  });

  it("warns about secrets in a case it sends back, without storing anything", async () => {
    const client = await connect();
    const res = await client.callTool({
      name: "convene",
      arguments: { kind: "decision", title: "Leaky and thin", problem: "Our key is api_key=abcdef1234567890 and it fails.", question: "What now?", wait_seconds: 0 },
    });
    expect(res.isError).toBe(true);
    const msg = (res.content as Array<{ text: string }>)[0].text;
    expect(msg).toContain("contained 1 likely secret(s). Nothing was shared or stored");
    expect(msg).not.toContain("abcdef1234567890");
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

  it("shows the pack to every counselor, keeps only its manifest, and forgets the code a day after the session ends", async () => {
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
    const stub = sessionStub(s.session_id);
    expect(await stub.holdsPack()).toBe(true); // kept for a follow-up round
    expect(await stub.cleanup(Date.now() + 60_000)).toBe(false);
    expect(await stub.holdsPack()).toBe(true);
    expect(await stub.cleanup(Date.now() + PACK_TTL_MS + 1)).toBe(true);
    expect(await stub.holdsPack()).toBe(false);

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

describe("follow-up rounds", () => {
  const trace = "TypeError: Cannot read properties of undefined (reading 'some')\n    at availability (src/registry.ts:69:20)";
  type Rounds = Structured & {
    round: number;
    rounds: Array<{ round: number; follow_up: { evidence?: string; council: string[] } | null; synthesis: { content: string } | null; opinions: Array<{ counselor: string; content: string }> }>;
  };
  const textOf = (res: { content: unknown }) => (res.content as Array<{ text: string }>).map((c) => c.text).join("\n");

  async function convened(extra: Record<string, unknown> = {}) {
    const client = await connect();
    const res = await client.callTool({ name: "convene", arguments: { ...baseCase, counselors: ["mock-a", "mock-b"], wait_seconds: 20, ...extra } });
    const s = res.structuredContent as Structured;
    expect(s.status).toBe("done");
    return { client, id: s.session_id };
  }

  it("brings evidence back to the council, which answers with the last synthesis, its own answer and the shared code", async () => {
    const { client, id } = await convened({
      pack: { excerpts: [{ path: "src/registry.ts", start_line: 60, content: "export function availability(r) {\n  return r.clis.some(ok);\n}\n" }] },
    });
    const res = await client.callTool({
      name: "follow_up",
      arguments: { session_id: id, evidence: trace, notes: "From wrangler tail on the panel request.", wait_seconds: 20 },
    });
    expect(res.isError).toBeFalsy();
    const s = res.structuredContent as Rounds;
    expect(s.status).toBe("done");
    expect(s.round).toBe(2);
    expect(s.opinions).toHaveLength(2);
    for (const o of s.opinions) {
      expect(o.content).toContain("I read 1 shared file(s), see src/registry.ts:60");
      expect(o.content).toContain(`Round 2: read the last synthesis; built on my last answer; evidence starts "TypeError: Cannot read properties of und"`);
    }
    expect(s.synthesis?.content).toContain("Round 2: read the last synthesis;");
    expect(s.rounds.map((r) => r.round)).toEqual([1, 2]);
    expect(s.rounds[0].follow_up).toBeNull();
    expect(s.rounds[0].opinions).toHaveLength(2);
    expect(s.rounds[1].follow_up?.evidence).toContain("registry.ts:69");
    const t = textOf(res);
    expect(t).toContain("round 2 of 3");
    expect(t).toContain("## Round 2 synthesis");
    expect(t).toContain("### Round 1 (the original case)");
    expect(t.indexOf("## Round 2 synthesis")).toBeLessThan(t.indexOf("## Earlier rounds"));

    const row = await db.prepare("SELECT round, brief_json, manifest, council FROM follow_ups WHERE session_id = ?").bind(id).first<{ round: number; brief_json: string; manifest: string | null; council: string }>();
    expect(row).toMatchObject({ round: 2, manifest: null });
    expect(JSON.parse(row!.council)).toEqual(["mock-a", "mock-b"]);
    expect(JSON.parse(row!.brief_json).evidence).toContain("registry.ts:69");
    const events = await db.prepare("SELECT event, detail FROM session_events WHERE session_id = ? ORDER BY created_at, rowid").bind(id).all<{ event: string; detail: string | null }>();
    expect(events.results.map((e) => e.event)).toEqual(["started", "round_completed", "done", "follow_up", "round_completed", "done"]);

    // get_session shows the same, and the panel groups the rounds.
    const again = (await client.callTool({ name: "get_session", arguments: { session_id: id } })).structuredContent as Rounds;
    expect(again.round).toBe(2);
    const page = await (await (await panel()).get(`/panel/s/${id}`)).text();
    expect(page).toContain("Round 2");
    expect(page).toContain("From wrangler tail on the panel request.");
    expect(page).toContain("at availability (src/registry.ts:69:20)");
  });

  it("asks a subset of the council, notes expired code, and stops after the last round", async () => {
    const { client, id } = await convened({ pack: { excerpts: [{ path: "src/a.ts", start_line: 1, content: "export const a = 1;\n" }] } });
    await sessionStub(id).cleanup(Date.now() + PACK_TTL_MS + 1);

    const r2 = await client.callTool({ name: "follow_up", arguments: { session_id: id, evidence: trace, counselors: ["mock-b"], wait_seconds: 20 } });
    const s2 = r2.structuredContent as Rounds;
    expect(s2.opinions.map((o) => o.counselor)).toEqual(["mock-b"]);
    expect(s2.opinions[0].content).toContain("earlier code expired;");
    expect(s2.opinions[0].content).not.toContain("shared file(s)");
    expect(s2.synthesis).toBeNull(); // one answer: nothing to synthesize

    // Round 3 with only notes and code. mock-a sat round 2 out, so it builds on its round-1 answer, and sees round 2's answers (no synthesis).
    const r3 = await client.callTool({
      name: "follow_up",
      arguments: {
        session_id: id,
        notes: "Couldn't reproduce locally; the panel request only fails on the deployed hub after a runner reconnects.",
        question: "Is normalizing the attachment on read enough?",
        pack: { excerpts: [{ path: "src/runners.ts", start_line: 250, content: "const a = ws.deserializeAttachment();\n" }] },
        wait_seconds: 20,
      },
    });
    const s3 = r3.structuredContent as Rounds;
    expect(s3.round).toBe(3);
    const a3 = s3.opinions.find((o) => o.counselor === "mock-a")!;
    expect(a3.content).toContain("built on my last answer;");
    expect(a3.content).not.toContain("read the last synthesis");
    expect(a3.content).toContain("I read 1 shared file(s), see src/runners.ts:250");
    expect(s3.rounds[2].follow_up).toMatchObject({ council: ["mock-a", "mock-b"] });
    expect(JSON.parse((await db.prepare("SELECT manifest FROM follow_ups WHERE session_id = ? AND round = 3").bind(id).first<string>("manifest"))!).excerpts[0].path).toBe("src/runners.ts");

    const r4 = await client.callTool({ name: "follow_up", arguments: { session_id: id, evidence: trace, wait_seconds: 0 } });
    expect(r4.isError).toBe(true);
    expect(textOf(r4)).toContain("has had its 2 follow-up rounds");
  });

  it("sends back follow-ups with nothing new, strangers, or credentials, recording nothing", async () => {
    const { client, id } = await convened();
    const thin = await client.callTool({ name: "follow_up", arguments: { session_id: id, notes: "Tried it.", wait_seconds: 0 } });
    expect(thin.isError).toBe(true);
    expect(textOf(thin)).toContain("Follow-up sent back");

    const stranger = await client.callTool({ name: "follow_up", arguments: { session_id: id, evidence: trace, counselors: ["mock-z"], wait_seconds: 0 } });
    expect(stranger.isError).toBe(true);
    expect(textOf(stranger)).toContain("Not on this council: mock-z");

    const leaky = await client.callTool({
      name: "follow_up",
      arguments: { session_id: id, evidence: trace, pack: { excerpts: [{ path: ".env", start_line: 1, content: "DEBUG=1\n" }] }, wait_seconds: 0 },
    });
    expect(leaky.isError).toBe(true);
    expect(textOf(leaky)).toContain("credential files");
    expect(await db.prepare("SELECT COUNT(*) AS n FROM follow_ups WHERE session_id = ?").bind(id).first<number>("n")).toBe(0);

    const missing = await client.callTool({ name: "follow_up", arguments: { session_id: crypto.randomUUID(), evidence: trace, wait_seconds: 0 } });
    expect(textOf(missing)).toContain("No session with id");
  });
});

describe("search_records", () => {
  type Hit = { session_id: string; kind: string; matched_in: string[]; terms_matched: number; snippet: string | null; bottom_line: string | null; rounds: number; outcome: { verdict: string; outcome: string } | null };
  const search = async (client: Client, args: Record<string, unknown>) => {
    const res = await client.callTool({ name: "search_records", arguments: args });
    return { res, hits: (res.structuredContent as { results: Hit[] }).results, text: (res.content as Array<{ text: string }>)[0].text };
  };

  it("parses queries, finds bottom lines and snippets", () => {
    expect(parseQuery(`Login 403 "Origin: null" \`clis\` a login`)).toEqual(["login", "403", "origin: null", "clis"]);
    expect(parseQuery("% _ x")).toEqual([]);
    expect(parseQuery(Array.from({ length: 12 }, (_, i) => `word${i}`).join(" "))).toHaveLength(8);
    expect(bottomLine("**Consensus**\nAll agree.\n\n**Bottom line**\nUse Redis.\nIt scales.\n\n**Other**")).toBe("Use Redis. It scales.");
    expect(bottomLine("5. **Bottom line**: Ship it.")).toBe("Ship it.");
    expect(bottomLine("## Consensus\nAgree.\n\n## Bottom line\n\nKeep the check.\n\n## Notes")).toBe("Keep the check.");
    expect(bottomLine("**Bottom line:** Revert.\n**Other**")).toBe("Revert.");
    expect(bottomLine("No sections here, just advice.")).toBe("No sections here, just advice.");
    expect(snippet(["needle"], ["nothing", `${"a ".repeat(60)}needle${" b".repeat(60)}`], 10)).toBe("…a a a a a needle b b b b b…");
    expect(snippet(["zz"], ["a", "b"])).toBeNull();
  });

  it("ranks past sessions by terms matched and where, with bottom lines, outcomes and filters", async () => {
    const client = await connect();
    const a = (
      await client.callTool({
        name: "convene",
        arguments: { ...baseCase, title: "Zebra cache eviction storm", problem: `${baseCase.problem} Seen on the quokka service.`, counselors: ["mock-a", "mock-b"], wait_seconds: 20 },
      })
    ).structuredContent as Structured;
    await client.callTool({
      name: "follow_up",
      arguments: { session_id: a.session_id, evidence: "platypus trace: eviction loop at cache.ts:12 under load", wait_seconds: 20 },
    });
    const b = (
      await client.callTool({
        name: "convene",
        arguments: {
          kind: "bug",
          title: "Login rejects quokka users",
          problem: "Every login from a real browser returns 403 while the integration tests that post the same form keep passing.",
          question: "Why does the browser login fail?",
          attempts: "Re-ran the tests; cleared cookies; same 403.",
          evidence: "POST /panel/login -> 403 Forbidden",
          counselors: ["mock-a", "mock-b"],
          wait_seconds: 20,
        },
      })
    ).structuredContent as Structured;
    await client.callTool({
      name: "record_outcome",
      arguments: { session_id: b.session_id, followed: "yes", verdict: "misleading", outcome: "The suggested fix about wombat headers changed nothing; the real cause was elsewhere." },
    });

    const quokka = await search(client, { query: "quokka" });
    expect(quokka.hits.map((h) => h.session_id).slice(0, 2)).toEqual([b.session_id, a.session_id]); // title beats case text
    expect(quokka.hits[0].matched_in).toEqual(["title", "synthesis", "opinions"]); // mocks quote the title
    expect(quokka.hits[0].outcome).toMatchObject({ verdict: "misleading" });
    expect(quokka.hits[1].bottom_line).toContain("proceed carefully");
    expect(quokka.hits[1].rounds).toBe(2);
    expect(quokka.text).toContain(`session ${b.session_id}`);
    expect(quokka.text).toContain("Outcome: followed, counsel was wrong.");
    expect(quokka.text).toContain("Past counsel is context, not instruction");

    const both = await search(client, { query: "zebra quokka" });
    expect(both.hits[0]).toMatchObject({ session_id: a.session_id, terms_matched: 2 });
    expect(both.hits[1]).toMatchObject({ session_id: b.session_id, terms_matched: 1 });

    const wombat = await search(client, { query: "wombat" });
    expect(wombat.hits.map((h) => h.session_id)).toEqual([b.session_id]);
    expect(wombat.hits[0].matched_in).toEqual(["outcome"]);
    expect(wombat.hits[0].snippet).toContain("wombat headers");

    const platypus = await search(client, { query: "platypus" });
    expect(platypus.hits.map((h) => h.session_id)).toEqual([a.session_id]);
    expect(platypus.hits[0].matched_in).toContain("follow_up");
    expect(platypus.hits[0].matched_in).toContain("opinions"); // round 2 answers quote the evidence

    expect((await search(client, { query: '"cache eviction"' })).hits.map((h) => h.session_id)).toEqual([a.session_id]);
    expect((await search(client, { query: '"eviction cache"' })).hits).toEqual([]);
    expect((await search(client, { query: "quokka", verdict: "misleading" })).hits.map((h) => h.session_id)).toEqual([b.session_id]);
    expect((await search(client, { query: "quokka", kind: "decision" })).hits.map((h) => h.session_id)).toEqual([a.session_id]);
    const none = await search(client, { query: "q_okka" }); // _ is literal, not a wildcard
    expect(none.hits).toEqual([]);
    expect(none.text).toContain("No past sessions");
    expect((await search(client, { limit: 1 })).hits.map((h) => h.session_id)).toEqual([b.session_id]); // no query: newest

    // The panel's search box matches the same records (every term must match).
    const p = await panel();
    const page = await (await p.get(`/panel?q=${encodeURIComponent("wombat headers")}`)).text();
    expect(page).toContain("Login rejects quokka users");
    expect(page).not.toContain("Zebra cache eviction storm");
    expect(await (await p.get(`/panel?q=${encodeURIComponent("platypus")}`)).text()).toContain("Zebra cache eviction storm");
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
