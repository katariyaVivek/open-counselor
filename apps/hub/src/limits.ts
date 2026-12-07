import { randomToken, sha256Hex } from "./crypto.js";
import { recordConfigEvent } from "./config-store.js";

/**
 * Agent tokens and daily limits. A round is one pass of the council: a
 * convene is round 1, each follow_up another. Limits are counted per UTC day
 * and checked before a round starts, so a round already running always
 * finishes; two rounds racing at the limit can both start (a soft limit).
 */

const now = () => new Date().toISOString();

// ---------- settings ----------

export interface Limits {
  /** Rounds one agent (seeker name) may start per UTC day; null = no limit. */
  roundsPerAgent: number | null;
  /** Rounds all agents together may start per UTC day; null = no limit. */
  roundsTotal: number | null;
  /** Tokens API counselors may report per UTC day; null = no limit. Runner (subscription) turns don't report tokens. */
  tokensPerDay: number | null;
  /** Owner's pause switch: no new rounds, and running sessions stop at their next step. */
  paused: boolean;
}

export const DEFAULT_LIMITS: Limits = { roundsPerAgent: 30, roundsTotal: 60, tokensPerDay: null, paused: false };

const KEYS = { roundsPerAgent: "rounds_per_agent", roundsTotal: "rounds_total", tokensPerDay: "tokens_per_day", paused: "paused" } as const;

export async function getLimits(db: D1Database): Promise<Limits> {
  const { results } = await db.prepare("SELECT key, value FROM settings").all<{ key: string; value: string }>();
  const v = new Map(results.map((r) => [r.key, r.value]));
  const num = (k: keyof typeof KEYS, d: number | null) => {
    if (!v.has(KEYS[k])) return d;
    const n = Number(v.get(KEYS[k]));
    return v.get(KEYS[k]) === "" || !Number.isFinite(n) ? null : n;
  };
  return {
    roundsPerAgent: num("roundsPerAgent", DEFAULT_LIMITS.roundsPerAgent),
    roundsTotal: num("roundsTotal", DEFAULT_LIMITS.roundsTotal),
    tokensPerDay: num("tokensPerDay", DEFAULT_LIMITS.tokensPerDay),
    paused: v.get(KEYS.paused) === "1",
  };
}

export async function isPaused(db: D1Database): Promise<boolean> {
  return (await db.prepare("SELECT value FROM settings WHERE key = ?").bind(KEYS.paused).first<string>("value")) === "1";
}

async function putSettings(db: D1Database, values: Partial<Record<keyof typeof KEYS, string>>): Promise<void> {
  const at = now();
  await db.batch(
    Object.entries(values).map(([k, value]) =>
      db
        .prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
        .bind(KEYS[k as keyof typeof KEYS], value, at),
    ),
  );
}

export async function setLimits(db: D1Database, l: Pick<Limits, "roundsPerAgent" | "roundsTotal" | "tokensPerDay">): Promise<void> {
  const s = (n: number | null) => (n === null ? "" : String(n));
  await putSettings(db, { roundsPerAgent: s(l.roundsPerAgent), roundsTotal: s(l.roundsTotal), tokensPerDay: s(l.tokensPerDay) });
  await recordConfigEvent(db, "limits_changed", "limits", {
    rounds_per_agent: l.roundsPerAgent,
    rounds_total: l.roundsTotal,
    tokens_per_day: l.tokensPerDay,
  });
}

export async function setPaused(db: D1Database, paused: boolean): Promise<void> {
  await putSettings(db, { paused: paused ? "1" : "0" });
  await recordConfigEvent(db, paused ? "councils_paused" : "councils_resumed", "pause");
}

// ---------- usage ----------

/** Start of the current UTC day, as stored timestamps compare. */
export function dayStart(at = new Date()): string {
  return `${at.toISOString().slice(0, 10)}T00:00:00.000Z`;
}

/** When the daily counts reset, e.g. "in 5h 20m". */
export function resetsIn(at = new Date()): string {
  const next = Date.parse(dayStart(at)) + 86_400_000;
  const mins = Math.max(1, Math.ceil((next - at.getTime()) / 60_000));
  return mins >= 60 ? `in ${Math.floor(mins / 60)}h ${mins % 60}m` : `in ${mins}m`;
}

export interface Usage {
  roundsTotal: number;
  /** Rounds by seeker name. */
  roundsByAgent: Map<string, number>;
  tokens: number;
}

export async function usageToday(db: D1Database, at = new Date()): Promise<Usage> {
  const since = dayStart(at);
  const [rounds, tokens] = await db.batch<{ seeker: string; n: number } | { tokens: number | null }>([
    // Rounds are counted by their claims (see claimSql): one per convene or follow-up that passed the limits.
    db.prepare("SELECT seeker, COUNT(*) AS n FROM round_claims WHERE created_at >= ? GROUP BY seeker").bind(since),
    db
      .prepare(
        "SELECT COALESCE(SUM(json_extract(usage_json, '$.inputTokens')), 0) + COALESCE(SUM(json_extract(usage_json, '$.outputTokens')), 0) AS tokens FROM turns WHERE created_at >= ?",
      )
      .bind(since),
  ]);
  const byAgent = new Map((rounds.results as Array<{ seeker: string; n: number }>).map((r) => [r.seeker, r.n]));
  return {
    roundsTotal: [...byAgent.values()].reduce((a, b) => a + b, 0),
    roundsByAgent: byAgent,
    tokens: (tokens.results[0] as { tokens: number | null } | undefined)?.tokens ?? 0,
  };
}

/**
 * Claims one round for `seeker` only if, counting claims already made today,
 * it stays within both caps. One statement, so parallel calls can't all pass
 * a check before any of them is counted.
 */
async function claimRoundAtomically(db: D1Database, seeker: string, at: Date, perAgent: number | null, total: number | null): Promise<boolean> {
  const res = await db
    .prepare(
      "INSERT INTO round_claims (id, created_at, seeker) SELECT ?1, ?2, ?3 " +
        "WHERE (?4 IS NULL OR (SELECT COUNT(*) FROM round_claims WHERE seeker = ?3 AND created_at >= ?5) < ?4) " +
        "AND (?6 IS NULL OR (SELECT COUNT(*) FROM round_claims WHERE created_at >= ?5) < ?6)",
    )
    .bind(crypto.randomUUID(), at.toISOString(), seeker, perAgent, dayStart(at), total)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export const PAUSED_ERROR = "The owner has paused Open Counselor councils, so no new rounds can start. Carry on without counsel, or try again later.";

/**
 * Whether `seeker` may start another round now; if not, why, in words an agent can relay.
 * `cap` lowers this agent's daily limit (a restrict sanction); it never raises it.
 */
export async function checkRound(
  db: D1Database,
  seeker: string,
  at = new Date(),
  cap?: { rounds: number; why: string },
  claim = false,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const limits = await getLimits(db);
  const result = await checkRoundOnce(db, limits, seeker, at, cap);
  if (!result.ok || !claim) return result;
  // Passed the check: now take the round, unless a parallel call took the last one first.
  const perAgent = cap ? (limits.roundsPerAgent === null ? cap.rounds : Math.min(limits.roundsPerAgent, cap.rounds)) : limits.roundsPerAgent;
  if (await claimRoundAtomically(db, seeker, at, perAgent, limits.roundsTotal)) return { ok: true };
  const again = await checkRoundOnce(db, limits, seeker, at, cap);
  return again.ok ? { ok: false, error: "Daily limit reached: another request took the last council round just now. Try again tomorrow, or ask the owner to raise the limit." } : again;
}

async function checkRoundOnce(
  db: D1Database,
  limits: Limits,
  seeker: string,
  at: Date,
  cap?: { rounds: number; why: string },
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (limits.paused) return { ok: false, error: PAUSED_ERROR };
  if (cap) {
    const capped = limits.roundsPerAgent === null ? cap.rounds : Math.min(limits.roundsPerAgent, cap.rounds);
    if (capped !== limits.roundsPerAgent) {
      const mine = (await usageToday(db, at)).roundsByAgent.get(seeker) ?? 0;
      if (mine >= capped) {
        return {
          ok: false,
          error: `Daily limit reached: you (${seeker}) are ${cap.why}, so you may start ${capped} council rounds a day and have started ${mine}. The count resets at 00:00 UTC (${resetsIn(at)}).`,
        };
      }
    }
  }
  if (limits.roundsPerAgent === null && limits.roundsTotal === null && limits.tokensPerDay === null) return { ok: true };
  const usage = await usageToday(db, at);
  const later = `The daily count resets at 00:00 UTC (${resetsIn(at)}); the owner can change limits in the panel.`;
  const mine = usage.roundsByAgent.get(seeker) ?? 0;
  if (limits.roundsPerAgent !== null && mine >= limits.roundsPerAgent) {
    return { ok: false, error: `Daily limit reached: you (${seeker}) have started ${mine} of ${limits.roundsPerAgent} council rounds today. ${later}` };
  }
  if (limits.roundsTotal !== null && usage.roundsTotal >= limits.roundsTotal) {
    return { ok: false, error: `Daily limit reached: ${usage.roundsTotal} of ${limits.roundsTotal} council rounds have been started today across all agents. ${later}` };
  }
  if (limits.tokensPerDay !== null && usage.tokens >= limits.tokensPerDay) {
    return { ok: false, error: `Daily limit reached: API counselors have used ${usage.tokens} of ${limits.tokensPerDay} tokens today. ${later}` };
  }
  return { ok: true };
}

// ---------- agent tokens ----------

export const SEEKER_TOKEN_PREFIX = "ocs_";
export const AGENT_NAME = /^[A-Za-z0-9._-]{1,40}$/;

export interface SeekerTokenInfo {
  id: string;
  name: string;
  createdAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
}

export async function createSeekerToken(db: D1Database, name: string): Promise<{ id: string; token: string }> {
  const id = crypto.randomUUID();
  const token = randomToken(SEEKER_TOKEN_PREFIX);
  await db
    .prepare("INSERT INTO seeker_tokens (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)")
    .bind(id, name, await sha256Hex(token), now())
    .run();
  await recordConfigEvent(db, "agent_token_created", id, { name });
  return { id, token };
}

export async function listSeekerTokens(db: D1Database): Promise<SeekerTokenInfo[]> {
  const { results } = await db
    .prepare("SELECT id, name, created_at, revoked_at, last_used_at FROM seeker_tokens ORDER BY revoked_at IS NOT NULL, created_at")
    .all<{ id: string; name: string; created_at: string; revoked_at: string | null; last_used_at: string | null }>();
  return results.map((r) => ({ id: r.id, name: r.name, createdAt: r.created_at, revokedAt: r.revoked_at, lastUsedAt: r.last_used_at }));
}

export async function revokeSeekerToken(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare("UPDATE seeker_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(now(), id).run();
  if (res.meta.changes) await recordConfigEvent(db, "agent_token_revoked", id);
  return res.meta.changes > 0;
}

/** The token's id and agent name if it's a live panel token. */
export async function findSeekerToken(db: D1Database, token: string): Promise<{ id: string; name: string } | null> {
  if (!token.startsWith(SEEKER_TOKEN_PREFIX)) return null;
  return db
    .prepare("SELECT id, name FROM seeker_tokens WHERE token_hash = ? AND revoked_at IS NULL")
    .bind(await sha256Hex(token))
    .first<{ id: string; name: string }>();
}

/** Marks a token used, writing at most every five minutes. */
export async function touchSeekerToken(db: D1Database, id: string, at = new Date()): Promise<void> {
  const stale = new Date(at.getTime() - 5 * 60_000).toISOString();
  await db
    .prepare("UPDATE seeker_tokens SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)")
    .bind(at.toISOString(), id, stale)
    .run();
}
