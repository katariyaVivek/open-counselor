import type { CaseBrief, Counselor, Mode, TurnKind, TurnRecord } from "@open-counselor/core";

/**
 * The append-only ledger. Every function here INSERTs; there are no update or
 * delete paths, and D1 triggers reject them anyway (see migrations/0001_init.sql).
 */

const now = () => new Date().toISOString();

export interface NewCase {
  id: string;
  seeker: string;
  mode: Mode;
  brief: CaseBrief;
  redactions: string[];
}

export async function recordCase(db: D1Database, c: NewCase): Promise<void> {
  await db
    .prepare(
      "INSERT INTO cases (id, created_at, seeker, mode, title, brief_json, redactions) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(c.id, now(), c.seeker, c.mode, c.brief.title, JSON.stringify(c.brief), JSON.stringify(c.redactions))
    .run();
}

export async function recordSession(
  db: D1Database,
  s: { id: string; caseId: string; council: string[] },
): Promise<void> {
  await db
    .prepare("INSERT INTO sessions (id, case_id, created_at, council) VALUES (?, ?, ?, ?)")
    .bind(s.id, s.caseId, now(), JSON.stringify(s.council))
    .run();
}

export type SessionEvent = "started" | "round_completed" | "done" | "failed";

export async function recordEvent(
  db: D1Database,
  sessionId: string,
  event: SessionEvent,
  detail?: string,
): Promise<void> {
  await db
    .prepare("INSERT INTO session_events (id, session_id, created_at, event, detail) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), sessionId, now(), event, detail ?? null)
    .run();
}

/** Registers a counselor/model pair the first time it is seen. */
export async function recordCounselor(db: D1Database, c: Pick<Counselor, "id" | "adapter" | "model">): Promise<void> {
  await db
    .prepare(
      "INSERT OR IGNORE INTO counselors (id, counselor, adapter, model, first_seen) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(`${c.id}@${c.model}`, c.id, c.adapter, c.model, now())
    .run();
}

export function turnId(sessionId: string, round: number, kind: TurnKind, counselorId: string): string {
  return `${sessionId}:${round}:${kind}:${counselorId}`;
}

/**
 * Records one turn. Turn ids are deterministic, so if a step is retried after
 * a crash the second insert is ignored instead of duplicating history.
 */
export async function recordTurn(
  db: D1Database,
  t: Omit<TurnRecord, "id" | "createdAt">,
): Promise<void> {
  await db
    .prepare(
      "INSERT OR IGNORE INTO turns (id, session_id, round, counselor_id, kind, content, model, usage_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(
      turnId(t.sessionId, t.round, t.kind, t.counselorId),
      t.sessionId,
      t.round,
      t.counselorId,
      t.kind,
      t.content,
      t.model,
      t.usage ? JSON.stringify(t.usage) : null,
      now(),
    )
    .run();
}

interface TurnRow {
  id: string;
  session_id: string;
  round: number;
  counselor_id: string;
  kind: TurnKind;
  content: string;
  model: string | null;
  usage_json: string | null;
  created_at: string;
}

export async function listTurns(db: D1Database, sessionId: string): Promise<TurnRecord[]> {
  const { results } = await db
    .prepare("SELECT * FROM turns WHERE session_id = ? ORDER BY round, created_at, id")
    .bind(sessionId)
    .all<TurnRow>();
  return results.map((r) => ({
    id: r.id,
    sessionId: r.session_id,
    round: r.round,
    counselorId: r.counselor_id,
    kind: r.kind,
    content: r.content,
    model: r.model,
    usage: r.usage_json ? JSON.parse(r.usage_json) : null,
    createdAt: r.created_at,
  }));
}

export interface SessionSummary {
  sessionId: string;
  caseId: string;
  seeker: string;
  mode: Mode;
  title: string;
  brief: CaseBrief;
  council: string[];
  createdAt: string;
  lastEvent: SessionEvent | null;
  lastEventDetail: string | null;
}

export async function getSessionSummary(db: D1Database, sessionId: string): Promise<SessionSummary | null> {
  const row = await db
    .prepare(
      `SELECT s.id AS session_id, s.case_id, s.council, s.created_at, c.seeker, c.mode, c.title, c.brief_json,
              (SELECT event  FROM session_events e WHERE e.session_id = s.id ORDER BY e.created_at DESC, e.rowid DESC LIMIT 1) AS last_event,
              (SELECT detail FROM session_events e WHERE e.session_id = s.id ORDER BY e.created_at DESC, e.rowid DESC LIMIT 1) AS last_detail
         FROM sessions s JOIN cases c ON c.id = s.case_id
        WHERE s.id = ?`,
    )
    .bind(sessionId)
    .first<{
      session_id: string;
      case_id: string;
      council: string;
      created_at: string;
      seeker: string;
      mode: Mode;
      title: string;
      brief_json: string;
      last_event: SessionEvent | null;
      last_detail: string | null;
    }>();
  if (!row) return null;
  return {
    sessionId: row.session_id,
    caseId: row.case_id,
    seeker: row.seeker,
    mode: row.mode,
    title: row.title,
    brief: JSON.parse(row.brief_json),
    council: JSON.parse(row.council),
    createdAt: row.created_at,
    lastEvent: row.last_event,
    lastEventDetail: row.last_detail,
  };
}
