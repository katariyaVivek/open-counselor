import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { recordCase, recordSession } from "../src/ledger.js";
import { DEFAULT_LIMITS, dayStart, resetsIn, setLimits, setPaused } from "../src/limits.js";
import type { CouncilSession } from "../src/session.js";
import { TEST_TOKEN } from "./constants.js";
import { BASE, flashOf, hub, kase, panel, sleep } from "./helpers.js";

const db = (env as unknown as { DB: D1Database }).DB;
const sessions = (env as unknown as { SESSIONS: DurableObjectNamespace<CouncilSession> }).SESSIONS;

async function connect(token: string) {
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: (input, init) => hub.fetch(new Request(input, init)),
  });
  const client = new Client({ name: "agent-test", version: "0" });
  await client.connect(transport);
  return client;
}
const convene = (client: Client) => client.callTool({ name: "convene", arguments: { ...kase, counselors: ["mock-a", "mock-b"], wait_seconds: 20 } });
const textOf = (res: { content: unknown }) => (res.content as Array<{ text: string }>)[0].text;

async function newAgent(name: string): Promise<{ token: string; page: string }> {
  const p = await panel();
  const res = await p.post("/panel/connections/agents", { name });
  expect(res.status).toBe(200);
  const page = await res.text();
  const token = /ocs_[0-9a-f]{64}/.exec(page)?.[0];
  expect(token).toBeTruthy();
  return { token: token!, page };
}

afterEach(async () => {
  await setLimits(db, DEFAULT_LIMITS);
  await setPaused(db, false);
});

describe("agent tokens", () => {
  it("creates a token shown once, records the agent's name on cases, and revokes it", async () => {
    const { token, page } = await newAgent("phone-claude");
    expect(page).toContain("Shown only now");
    expect(page).toContain(`claude mcp add --transport http open-counselor ${BASE}/mcp --header`);
    expect(page).toContain(`Authorization: Bearer ${token}`);
    const row = await db.prepare("SELECT token_hash FROM seeker_tokens WHERE name = 'phone-claude'").first<string>("token_hash");
    expect(row).toMatch(/^[0-9a-f]{64}$/);
    expect(row).not.toContain(token.slice(4));

    const client = await connect(token);
    const s = (await convene(client)).structuredContent as { session_id: string; status: string };
    expect(s.status).toBe("done");
    const seeker = await db
      .prepare("SELECT c.seeker FROM sessions s JOIN cases c ON c.id = s.case_id WHERE s.id = ?")
      .bind(s.session_id)
      .first<string>("seeker");
    expect(seeker).toBe("phone-claude");

    const p = await panel();
    await sleep(50); // last-used is written in the background
    const list = await (await p.get("/panel/connections")).text();
    expect(list).toContain("phone-claude");
    expect(list).toContain("1 round today");
    expect(list).not.toContain("last used never");
    expect(list).not.toContain(token); // never shown again
    expect(list).toContain("test-agent"); // from the SEEKER_TOKENS secret
    expect(list).toContain("from the <code>SEEKER_TOKENS</code> secret");

    const id = await db.prepare("SELECT id FROM seeker_tokens WHERE name = 'phone-claude'").first<string>("id");
    expect(flashOf(await p.post("/panel/connections/agents/revoke", { id: id! }))).toContain("Token revoked");
    const refused = await hub.fetch(new Request(`${BASE}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{}" }));
    expect(refused.status).toBe(401);
    expect(((await refused.json()) as { error_description: string }).error_description).toContain("revoked");
    expect(flashOf(await p.post("/panel/connections/agents/revoke", { id: id! }))).toContain("already revoked");
  });

  it("rejects bad names and made-up tokens", async () => {
    const p = await panel();
    expect(flashOf(await p.post("/panel/connections/agents", { name: "two words" }))).toContain("letters, digits");
    const res = await hub.fetch(new Request(`${BASE}/mcp`, { method: "POST", headers: { authorization: `Bearer ocs_${"0".repeat(64)}` }, body: "{}" }));
    expect(res.status).toBe(401);
  });
});

describe("daily limits", () => {
  it("counts rounds per agent and in total, convene and follow_up alike", async () => {
    const p = await panel();
    expect(flashOf(await p.post("/panel/limits", { rounds_per_agent: "1", rounds_total: "", tokens_per_day: "" }))).toContain("Limits saved");
    const { token } = await newAgent("limited-bot");
    const bot = await connect(token);
    const first = (await convene(bot)).structuredContent as { session_id: string };

    const again = await convene(bot);
    expect(again.isError).toBe(true);
    expect(textOf(again)).toContain("Daily limit reached: you (limited-bot) have started 1 of 1 council rounds today");
    expect(textOf(again)).toContain("resets at 00:00 UTC");
    const followUp = await bot.callTool({
      name: "follow_up",
      arguments: { session_id: first.session_id, evidence: "Error: boom at handler (src/a.ts:3)", wait_seconds: 0 },
    });
    expect(textOf(followUp)).toContain("Daily limit reached");
    expect(await db.prepare("SELECT COUNT(*) AS n FROM follow_ups WHERE session_id = ?").bind(first.session_id).first<number>("n")).toBe(0);

    // Another agent has its own count, until the total is reached.
    const other = await connect(TEST_TOKEN);
    expect(((await convene(other)).structuredContent as { status: string }).status).toBe("done");
    const total = await db
      .prepare("SELECT (SELECT COUNT(*) FROM sessions WHERE created_at >= ?1) + (SELECT COUNT(*) FROM follow_ups WHERE created_at >= ?1) AS n")
      .bind(dayStart())
      .first<number>("n");
    await p.post("/panel/limits", { rounds_per_agent: "", rounds_total: String(total), tokens_per_day: "" });
    const capped = await convene(other);
    expect(textOf(capped)).toContain(`${total} of ${total} council rounds have been started today across all agents`);

    // Usage shows in the panel.
    const page = await (await p.get("/panel/connections")).text();
    expect(page).toContain(`${total} of ${total}</b> rounds`);
    expect(await (await p.get("/panel")).text()).toContain(`Today: ${total} of ${total} rounds`);
  });

  it("caps tokens reported by API counselors, and validates the form", async () => {
    const p = await panel();
    const client = await connect(TEST_TOKEN);
    await convene(client); // mocks report usage
    await p.post("/panel/limits", { rounds_per_agent: "", rounds_total: "", tokens_per_day: "1" });
    const res = await convene(client);
    expect(textOf(res)).toMatch(/API counselors have used \d+ of 1 tokens today/);

    for (const bad of ["0", "-3", "1.5", "lots"]) {
      expect(flashOf(await p.post("/panel/limits", { rounds_per_agent: bad, rounds_total: "", tokens_per_day: "" }))).toContain("whole numbers");
    }
    await p.post("/panel/limits", { rounds_per_agent: "", rounds_total: "", tokens_per_day: "" });
    expect(((await convene(client)).structuredContent as { status: string }).status).toBe("done");
    expect(resetsIn(new Date("2026-01-01T22:30:00Z"))).toBe("in 1h 30m");
    expect(resetsIn(new Date("2026-01-01T23:59:30Z"))).toBe("in 1m");
  });
});

describe("pause switch", () => {
  it("refuses new rounds, stops running sessions, and resumes", async () => {
    const p = await panel();
    const client = await connect(TEST_TOKEN);
    const done = (await convene(client)).structuredContent as { session_id: string };

    expect(flashOf(await p.post("/panel/pause", { paused: "1", return: "/panel" }))).toContain("Councils paused");
    const home = await (await p.get("/panel")).text();
    expect(home).toContain("Councils are paused.");
    expect(home).toContain("Resume councils");
    const refused = await convene(client);
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("The owner has paused Open Counselor councils");

    // A session that was about to start stops at its first step.
    const sessionId = crypto.randomUUID();
    const caseId = crypto.randomUUID();
    await recordCase(db, { id: caseId, seeker: "test-agent", mode: "advise", brief: { title: "t", problem: "p", question: "q" }, redactions: [] });
    await recordSession(db, { id: sessionId, caseId, council: ["mock-a"] });
    const stub = sessions.get(sessions.idFromName(sessionId));
    await stub.start({ sessionId, mode: "advise", brief: { title: "t", problem: "p", question: "q" }, council: ["mock-a"] });
    await waitFor(async () => (await stub.status())?.phase === "failed");
    expect(await db.prepare("SELECT COUNT(*) AS n FROM turns WHERE session_id = ?").bind(sessionId).first<number>("n")).toBe(0);

    // A follow-up round that slips through stops too, leaving earlier rounds standing.
    const doneStub = sessions.get(sessions.idFromName(done.session_id));
    const r = await doneStub.followUp({ followUp: { evidence: "Error: boom at handler (src/a.ts:3)" }, manifest: null, seeker: "test-agent", redactions: [] });
    expect(r.ok).toBe(true);
    await waitFor(async () => (await doneStub.status())?.phase === "done");
    const last = await db
      .prepare("SELECT event, detail FROM session_events WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .bind(done.session_id)
      .first<{ event: string; detail: string }>();
    expect(last).toEqual({ event: "done", detail: "round 2 stopped: the owner paused councils; earlier rounds stand" });

    expect(flashOf(await p.post("/panel/pause", { paused: "0", return: "/panel/connections" }))).toContain("Councils resumed");
    expect(((await convene(client)).structuredContent as { status: string }).status).toBe("done");
    const events = await db.prepare("SELECT event FROM config_events WHERE event IN ('councils_paused', 'councils_resumed') ORDER BY created_at, rowid").all<{ event: string }>();
    expect(events.results.map((e) => e.event).slice(-2)).toEqual(["councils_paused", "councils_resumed"]);
  });
});

async function waitFor(check: () => Promise<boolean>, ms = 5000) {
  const until = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > until) throw new Error("timed out waiting");
    await sleep(50);
  }
}
