import type { HubEnv } from "./env.js";

/**
 * Scrubs: the owner's recovery when a secret got past redaction into the
 * ledger. A scrub replaces every occurrence of one string in one session's
 * rows (case, events, turns, decisions, outcomes, follow-ups, and for a
 * hearing its questions, testimony and findings) and in the session's live
 * state, drops any code it still holds, and records itself in `scrubs`:
 * when, why, which rows changed, and a hash of the string, never the string.
 *
 * The ledger stays append-only otherwise. Its update triggers stand down only
 * while `scrub_lock` holds a row, which happens inside the one transaction
 * (D1 batch) that does the scrub; deletes are never allowed.
 */

export const SCRUBBED = "[scrubbed]";
export const SCRUB_MIN = 8;
export const SCRUB_MAX = 4_000;

interface Target {
  table: string;
  columns: string[];
  /** SQL selecting this session's rows; `?1` is the session id. */
  where: string;
}

const TARGETS: Target[] = [
  { table: "cases", columns: ["title", "brief_json"], where: "id = (SELECT case_id FROM sessions WHERE id = ?1)" },
  { table: "session_events", columns: ["detail"], where: "session_id = ?1" },
  { table: "turns", columns: ["content"], where: "session_id = ?1" },
  { table: "decisions", columns: ["decision", "reason"], where: "session_id = ?1" },
  { table: "outcomes", columns: ["outcome"], where: "session_id = ?1" },
  { table: "follow_ups", columns: ["brief_json"], where: "session_id = ?1" },
  { table: "hearings", columns: ["scope"], where: "id = ?1" },
  { table: "hearing_questions", columns: ["ask", "demand"], where: "hearing_id = ?1" },
  { table: "testimony", columns: ["answer", "evidence"], where: "hearing_id = ?1" },
  { table: "findings", columns: ["title", "finding", "evidence", "recommendation"], where: "hearing_id = ?1" },
  { table: "finding_events", columns: ["note"], where: "finding_id IN (SELECT id FROM findings WHERE hearing_id = ?1)" },
];

/** The forms a string takes in storage: as typed, and escaped inside JSON. */
export function scrubVariants(needle: string): string[] {
  const json = JSON.stringify(needle).slice(1, -1);
  return json === needle ? [needle] : [needle, json];
}

/** Replaces every variant in a string. */
export function scrubText(s: string, variants: string[]): string {
  return variants.reduce((acc, v) => acc.split(v).join(SCRUBBED), s);
}

async function sha256Hex(s: string): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export type ScrubResult =
  | { ok: true; id: string; counts: Record<string, number>; rows: number; state: { changed: boolean; packsDropped: number } }
  | { ok: false; error: string };

export async function scrubSession(env: HubEnv, sessionId: string, needle: string, reason: string, now = new Date()): Promise<ScrubResult> {
  if (needle.length < SCRUB_MIN) return { ok: false, error: `Give the exact text to remove, at least ${SCRUB_MIN} characters, so ordinary words aren't scrubbed.` };
  if (needle.length > SCRUB_MAX) return { ok: false, error: `That's longer than ${SCRUB_MAX} characters; scrub the secret itself.` };
  if (reason.trim().length < 3) return { ok: false, error: "Say why (it goes in the audit record)." };
  if (needle.includes(SCRUBBED)) return { ok: false, error: "That text contains the scrub marker itself." };
  const db = env.DB;
  const session = await db.prepare("SELECT id FROM sessions WHERE id = ?").bind(sessionId).first<{ id: string }>();
  if (!session) return { ok: false, error: "No such session." };

  const variants = scrubVariants(needle);
  const has = (col: string) => `(${variants.map((_, i) => `instr(${col}, ?${i + 2}) > 0`).join(" OR ")})`;
  const matchSql = (t: Target) => `${t.where} AND (${t.columns.map(has).join(" OR ")})`;
  const replaceSql = (col: string) => variants.reduce((expr, _, i) => `replace(${expr}, ?${i + 2}, ?${variants.length + 2})`, col);

  // The live state first: refuses while a round runs, so nothing is rewritten behind the council.
  const live = env.SESSIONS.get(env.SESSIONS.idFromName(sessionId));
  const state = await live.scrub(variants);
  if (!state.ok) return { ok: false, error: state.error };

  const counts: Record<string, number> = {};
  for (const t of TARGETS) {
    const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${t.table} WHERE ${matchSql(t)}`).bind(sessionId, ...variants).first<{ n: number }>();
    if (row?.n) counts[t.table] = row.n;
  }
  const rows = Object.values(counts).reduce((a, b) => a + b, 0);

  const id = crypto.randomUUID();
  const updates = TARGETS.filter((t) => counts[t.table]).map((t) =>
    db
      .prepare(`UPDATE ${t.table} SET ${t.columns.map((c) => `${c} = ${replaceSql(c)}`).join(", ")} WHERE ${matchSql(t)}`)
      .bind(sessionId, ...variants, SCRUBBED),
  );
  await db.batch([
    db.prepare("INSERT INTO scrub_lock (scrub_id) VALUES (?)").bind(id),
    ...updates,
    db.prepare("DELETE FROM scrub_lock WHERE scrub_id = ?").bind(id),
    db
      .prepare("INSERT INTO scrubs (id, session_id, created_at, needle_hash, needle_len, reason, counts) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(id, sessionId, now.toISOString(), await sha256Hex(needle), needle.length, scrubText(reason.trim().slice(0, 500), variants), JSON.stringify({ ...counts, live_state: state.changed, packs_dropped: state.packsDropped })),
  ]);
  return { ok: true, id, counts, rows, state: { changed: state.changed, packsDropped: state.packsDropped } };
}

export interface ScrubRecord {
  id: string;
  createdAt: string;
  needleLen: number;
  reason: string;
  counts: Record<string, number | boolean>;
}

export async function listScrubs(db: D1Database, sessionId: string): Promise<ScrubRecord[]> {
  const { results } = await db
    .prepare("SELECT id, created_at, needle_len, reason, counts FROM scrubs WHERE session_id = ? ORDER BY created_at")
    .bind(sessionId)
    .all<{ id: string; created_at: string; needle_len: number; reason: string; counts: string }>();
  return results.map((r) => ({ id: r.id, createdAt: r.created_at, needleLen: r.needle_len, reason: r.reason, counts: JSON.parse(r.counts) }));
}
