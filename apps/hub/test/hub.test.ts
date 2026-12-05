import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exports, env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { TEST_TOKEN } from "./constants.js";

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
  title: "Pick a cache",
  problem: "Our API reads are slow under load and we need a cache layer.",
  question: "Redis or an in-process LRU?",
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
    expect(tools).toEqual(["convene", "get_session", "list_counselors"]);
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

describe("ledger", () => {
  it("is append-only", async () => {
    await db
      .prepare("INSERT INTO corrections (id, created_at, target_table, target_id, note) VALUES ('c1', 'now', 'turns', 't1', 'n')")
      .run();
    await expect(db.prepare("UPDATE corrections SET note = 'changed'").run()).rejects.toThrow(/append-only/);
    await expect(db.prepare("DELETE FROM corrections").run()).rejects.toThrow(/append-only/);
  });
});
