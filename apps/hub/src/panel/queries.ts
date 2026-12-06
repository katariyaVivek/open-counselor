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
  /** Round 1 answers; follow-up rounds are counted in `rounds`. */
  opinions: number;
  errors: number;
  rounds: number;
  tokens: number;
  /** Verdict of the latest recorded outcome, if any. */
  verdict: string | null;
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
              (SELECT COUNT(*) FROM turns t WHERE t.session_id = s.id AND t.round = 1 AND t.kind = 'opinion') AS opinions,
              (SELECT COUNT(*) FROM turns t WHERE t.session_id = s.id AND t.round = 1 AND t.kind = 'error') AS errors,
              (SELECT COALESCE(MAX(round), 1) FROM turns t WHERE t.session_id = s.id) AS rounds,
              ${TOKENS_OF("t.session_id = s.id")} AS tokens,
              (SELECT verdict FROM outcomes o WHERE o.session_id = s.id ORDER BY o.created_at DESC, o.rowid DESC LIMIT 1) AS verdict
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
      rounds: number;
      tokens: number;
      verdict: string | null;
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
    rounds: r.rounds,
    tokens: r.tokens,
    verdict: r.verdict,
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

export interface SessionExtras {
  events: EventRow[];
  redactions: string[];
}

export async function sessionExtras(db: D1Database, sessionId: string, caseId: string): Promise<SessionExtras> {
  const [events, kase] = await db.batch([
    db.prepare("SELECT created_at, event, detail FROM session_events WHERE session_id = ? ORDER BY created_at, rowid").bind(sessionId),
    db.prepare("SELECT redactions FROM cases WHERE id = ?").bind(caseId),
  ]);
  const rows = <T>(r: D1Result<unknown>) => r.results as T[];
  return {
    events: rows<{ created_at: string; event: string; detail: string | null }>(events).map((e) => ({
      createdAt: e.created_at,
      event: e.event,
      detail: e.detail,
    })),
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
  /** Times an outcome credited this counselor's advice as right. */
  credited: number;
}

export async function counselorStats(db: D1Database): Promise<CounselorStat[]> {
  const { results } = await db
    .prepare(
      `SELECT counselor_id, MAX(model) AS model, COUNT(DISTINCT session_id) AS sessions,
              SUM(kind = 'opinion') AS opinions, SUM(kind = 'synthesis') AS syntheses, SUM(kind = 'error') AS errors,
              COALESCE(SUM(json_extract(usage_json, '$.inputTokens')), 0) AS input_tokens,
              COALESCE(SUM(json_extract(usage_json, '$.outputTokens')), 0) AS output_tokens,
              MAX(created_at) AS last_seen,
              (SELECT COUNT(*) FROM outcomes o, json_each(o.credit) j WHERE j.value = turns.counselor_id) AS credited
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
      credited: number;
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
    credited: r.credited,
  }));
}

export interface OutcomeTotals {
  sessions: number;
  helped: number;
  partly: number;
  noHelp: number;
  misleading: number;
}

/** Latest verdict per session, counted. */
export async function outcomeTotals(db: D1Database): Promise<OutcomeTotals> {
  const row = await db
    .prepare(
      `WITH latest AS (
         SELECT verdict FROM outcomes o
          WHERE o.rowid = (SELECT o2.rowid FROM outcomes o2 WHERE o2.session_id = o.session_id ORDER BY o2.created_at DESC, o2.rowid DESC LIMIT 1)
       )
       SELECT COUNT(*) AS sessions, SUM(verdict = 'helped') AS helped, SUM(verdict = 'partly') AS partly,
              SUM(verdict = 'no_help') AS no_help, SUM(verdict = 'misleading') AS misleading FROM latest`,
    )
    .first<{ sessions: number; helped: number | null; partly: number | null; no_help: number | null; misleading: number | null }>();
  return {
    sessions: row?.sessions ?? 0,
    helped: row?.helped ?? 0,
    partly: row?.partly ?? 0,
    noHelp: row?.no_help ?? 0,
    misleading: row?.misleading ?? 0,
  };
}
