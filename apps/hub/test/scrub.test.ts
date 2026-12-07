import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { flashOf, mcp, panel } from "./helpers.js";

import type { CouncilSession } from "../src/session.js";

const e = env as unknown as { DB: D1Database; SESSIONS: DurableObjectNamespace<CouncilSession> };
const db = e.DB;

// Not shaped like any credential the redactor knows, so it reaches the ledger the way a missed secret would.
const LEAK = 'mumble-"quoted"-passphrase-7731';

/** Every text column the scrub covers, joined, for one session. */
async function ledgerText(sessionId: string): Promise<string> {
  const queries = [
    "SELECT title || brief_json AS t FROM cases WHERE id = (SELECT case_id FROM sessions WHERE id = ?1)",
    "SELECT COALESCE(detail, '') AS t FROM session_events WHERE session_id = ?1",
    "SELECT content AS t FROM turns WHERE session_id = ?1",
    "SELECT brief_json AS t FROM follow_ups WHERE session_id = ?1",
    "SELECT outcome AS t FROM outcomes WHERE session_id = ?1",
    "SELECT decision || COALESCE(reason, '') AS t FROM decisions WHERE session_id = ?1",
  ];
  const parts: string[] = [];
  for (const q of queries) parts.push(...(await db.prepare(q).bind(sessionId).all<{ t: string }>()).results.map((r) => r.t));
  return parts.join("\n");
}

describe("scrubbing a secret from a session", () => {
  it("replaces it everywhere in the session, records an audit row without it, and keeps the ledger append-only", async () => {
    const client = await mcp();
    const res = await client.callTool({
      name: "convene",
      arguments: {
        kind: "decision",
        title: `Rotate ${LEAK} soon?`,
        problem: `The deploy passphrase ${LEAK} is shared between staging and production and we want to split it before launch.`,
        question: "Split it now or after launch?",
        constraints: "One operator.",
        counselors: ["mock-a", "mock-b"],
        wait_seconds: 20,
      },
    });
    const id = (res.structuredContent as { session_id: string }).session_id;
    await client.callTool({ name: "follow_up", arguments: { session_id: id, evidence: `grep shows ${LEAK} in two .env files`, wait_seconds: 20 } });
    await client.callTool({ name: "record_outcome", arguments: { session_id: id, followed: "yes", verdict: "helped", outcome: `Split it; ${LEAK} retired.` } });

    const before = await ledgerText(id);
    expect(before).toContain(LEAK);
    expect(before).toContain(JSON.stringify(LEAK).slice(1, -1)); // as stored inside JSON

    const p = await panel();
    expect(await (await p.get(`/panel/s/${id}`)).text()).toContain("Scrub text from this session");
    const short = await p.post(`/panel/s/${id}/scrub`, { needle: "abc", reason: "test" });
    expect(flashOf(short)).toContain("at least 8 characters");

    const done = await p.post(`/panel/s/${id}/scrub`, { needle: LEAK, reason: "passphrase leaked, rotated" });
    expect(done.status).toBe(303);
    expect(flashOf(done)).toMatch(/^Scrubbed \d+ record\(s\), the live state/);

    const after = await ledgerText(id);
    expect(after).not.toContain(LEAK);
    expect(after).not.toContain(JSON.stringify(LEAK).slice(1, -1));
    expect(after).toContain("[scrubbed]");

    const audit = await db.prepare("SELECT * FROM scrubs WHERE session_id = ?").bind(id).all<Record<string, string | number>>();
    expect(audit.results).toHaveLength(1);
    expect(JSON.stringify(audit.results[0])).not.toContain(LEAK);
    expect(audit.results[0].needle_len).toBe(LEAK.length);
    expect(JSON.parse(audit.results[0].counts as string)).toMatchObject({ cases: 1, turns: expect.any(Number), follow_ups: 1, outcomes: 1 });

    // The live state no longer holds it either.
    const live = await e.SESSIONS.get(e.SESSIONS.idFromName(id)).scrub([LEAK]);
    expect(live).toEqual({ ok: true, changed: false, packsDropped: 0 });

    // The panel shows the scrub, and the session still reads.
    const page = await (await p.get(`/panel/s/${id}`)).text();
    expect(page).toContain("passphrase leaked, rotated");
    expect(page).not.toContain(LEAK.replaceAll('"', "&quot;"));

    // Outside a scrub, the ledger is as append-only as ever, and the lock is empty.
    expect((await db.prepare("SELECT COUNT(*) AS n FROM scrub_lock").first<{ n: number }>())?.n).toBe(0);
    await expect(db.prepare("UPDATE turns SET content = 'x' WHERE session_id = ?").bind(id).run()).rejects.toThrow(/append-only/);
    await expect(db.prepare("DELETE FROM turns WHERE session_id = ?").bind(id).run()).rejects.toThrow(/append-only/);
    await expect(db.prepare("UPDATE scrubs SET reason = 'x'").run()).rejects.toThrow(/append-only/);
  });

  it("refuses unknown sessions", async () => {
    const p = await panel();
    const res = await p.post(`/panel/s/${crypto.randomUUID()}/scrub`, { needle: "long enough text", reason: "test" });
    expect(flashOf(res)).toContain("No such session");
  });
});
