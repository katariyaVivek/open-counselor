/** Read-only queries over the ledger for the control panel. */

export type ListStatus = "running" | "done" | "failed";

export interface SessionRow {
  id: string;
  createdAt: string;
  council: string[];
  title: string;
  mode: string;
  seeker: string;
  status: ListStatus;
  opinions: number;
  errors: number;
  tokens: number;
}

const LAST_EVENT =
  "(SELECT event FROM session_events e WHERE e.session_id = s.id ORDER BY e.created_at DESC, e.rowid DESC LIMIT 1)";
const TOKENS_OF = (where: string) =>
  `(SELECT COALESCE(SUM(json_extract(usage_json, '$.inputTokens')), 0) + COALESCE(SUM(json_extract(usage_json, '$.outputTokens')), 0) FROM turns t WHERE ${where})`;

export function statusFromEvent(event: string | null): ListStatus {
  return event === "done" || event === "failed" ? event : "running";
}

export async function listSessions(
  db: D1Database,
  opts: { q?: string; before?: string; limit: number },
): Promise<SessionRow[]> {
  const like = opts.q ? `%${opts.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
  const { results } = await db
    .prepare(
      `SELECT s.id, s.created_at, s.council, c.title, c.mode, c.seeker,
              ${LAST_EVENT} AS last_event,
              (SELECT COUNT(*) FROM turns t WHERE t.session_id = s.id AND t.kind = 'opinion') AS opinions,
              (SELECT COUNT(*) FROM turns t WHERE t.session_id = s.id AND t.kind = 'error') AS errors,
              ${TOKENS_OF("t.session_id = s.id")} AS tokens
         FROM sessions s JOIN cases c ON c.id = s.case_id
        WHERE (?1 IS NULL OR c.title LIKE ?1 ESCAPE '\\' OR c.brief_json LIKE ?1 ESCAPE '\\')
          AND (?2 IS NULL OR s.created_at < ?2)
        ORDER BY s.created_at DESC
        LIMIT ?3`,
    )
    .bind(like, opts.before ?? null, opts.limit)
    .all<{
      id: string;
      created_at: string;
      council: string;
      title: string;
      mode: string;
      seeker: string;
      last_event: string | null;
      opinions: number;
      errors: number;
      tokens: number;
    }>();
  return results.map((r) => ({
    id: r.id,
    createdAt: r.created_at,
    council: JSON.parse(r.council),
    title: r.title,
    mode: r.mode,
    seeker: r.seeker,
    status: statusFromEvent(r.last_event),
    opinions: r.opinions,
    errors: r.errors,
    tokens: r.tokens,
  }));
}

export interface Totals {
  sessions: number;
  last24h: number;
  tokens: number;
  opinions: number;
  errors: number;
}

export async function totals(db: D1Database, nowMs = Date.now()): Promise<Totals> {
  const since = new Date(nowMs - 24 * 3600 * 1000).toISOString();
  const row = await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM sessions) AS sessions,
              (SELECT COUNT(*) FROM sessions WHERE created_at >= ?1) AS last24h,
              ${TOKENS_OF("1 = 1")} AS tokens,
              (SELECT COUNT(*) FROM turns WHERE kind = 'opinion') AS opinions,
              (SELECT COUNT(*) FROM turns WHERE kind = 'error') AS errors`,
    )
    .bind(since)
    .first<Totals>();
  return row ?? { sessions: 0, last24h: 0, tokens: 0, opinions: 0, errors: 0 };
}

export interface EventRow {
  createdAt: string;
  event: string;
  detail: string | null;
}

export interface DecisionRow {
  createdAt: string;
  decision: string;
  reason: string | null;
}

export interface SessionExtras {
  events: EventRow[];
  decisions: DecisionRow[];
  outcomes: Array<{ createdAt: string; outcome: string }>;
  redactions: string[];
}

export async function sessionExtras(db: D1Database, sessionId: string, caseId: string): Promise<SessionExtras> {
  const [events, decisions, outcomes, kase] = await db.batch([
    db.prepare("SELECT created_at, event, detail FROM session_events WHERE session_id = ? ORDER BY created_at, rowid").bind(sessionId),
    db.prepare("SELECT created_at, decision, reason FROM decisions WHERE session_id = ? ORDER BY created_at").bind(sessionId),
    db.prepare("SELECT created_at, outcome FROM outcomes WHERE session_id = ? ORDER BY created_at").bind(sessionId),
    db.prepare("SELECT redactions FROM cases WHERE id = ?").bind(caseId),
  ]);
  const rows = <T>(r: D1Result<unknown>) => r.results as T[];
  return {
    events: rows<{ created_at: string; event: string; detail: string | null }>(events).map((e) => ({
      createdAt: e.created_at,
      event: e.event,
      detail: e.detail,
    })),
    decisions: rows<{ created_at: string; decision: string; reason: string | null }>(decisions).map((d) => ({
      createdAt: d.created_at,
      decision: d.decision,
      reason: d.reason,
    })),
    outcomes: rows<{ created_at: string; outcome: string }>(outcomes).map((o) => ({ createdAt: o.created_at, outcome: o.outcome })),
    redactions: JSON.parse(rows<{ redactions: string }>(kase)[0]?.redactions ?? "[]"),
  };
}

export interface CounselorStat {
  counselorId: string;
  model: string | null;
  sessions: number;
  opinions: number;
  syntheses: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  lastSeen: string;
}

export async function counselorStats(db: D1Database): Promise<CounselorStat[]> {
  const { results } = await db
    .prepare(
      `SELECT counselor_id, MAX(model) AS model, COUNT(DISTINCT session_id) AS sessions,
              SUM(kind = 'opinion') AS opinions, SUM(kind = 'synthesis') AS syntheses, SUM(kind = 'error') AS errors,
              COALESCE(SUM(json_extract(usage_json, '$.inputTokens')), 0) AS input_tokens,
              COALESCE(SUM(json_extract(usage_json, '$.outputTokens')), 0) AS output_tokens,
              MAX(created_at) AS last_seen
         FROM turns
        WHERE counselor_id <> 'moderator'
        GROUP BY counselor_id
        ORDER BY sessions DESC, counselor_id`,
    )
    .all<{
      counselor_id: string;
      model: string | null;
      sessions: number;
      opinions: number;
      syntheses: number;
      errors: number;
      input_tokens: number;
      output_tokens: number;
      last_seen: string;
    }>();
  return results.map((r) => ({
    counselorId: r.counselor_id,
    model: r.model,
    sessions: r.sessions,
    opinions: r.opinions,
    syntheses: r.syntheses,
    errors: r.errors,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    lastSeen: r.last_seen,
  }));
}
