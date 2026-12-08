import type { CaseBrief, Counselor, FollowUp, Mode, PackManifest, TurnKind, TurnRecord } from "@open-counselor/core";

/**
 * The append-only ledger. Every function here INSERTs; there are no update or
 * delete paths, and D1 triggers reject them anyway (see migrations/0001_init.sql).
 */

const now = () => new Date().toISOString();

export interface NewCase {
  id: string;
  seeker: string;
  mode: Mode;
  /** Stored without its pack; the pack's manifest goes in its own column. */
  brief: CaseBrief;
  redactions: string[];
  manifest?: PackManifest | null;
}

export async function recordCase(db: D1Database, c: NewCase): Promise<void> {
  await db
    .prepare(
      "INSERT INTO cases (id, created_at, seeker, mode, title, brief_json, redactions, manifest) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(
      c.id,
      now(),
      c.seeker,
      c.mode,
      c.brief.title,
      JSON.stringify({ ...c.brief, pack: undefined }),
      JSON.stringify(c.redactions),
      c.manifest ? JSON.stringify(c.manifest) : null,
    )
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

export type SessionEvent = "started" | "snapshot" | "round_completed" | "follow_up" | "media_skipped" | "done" | "failed";

export type ListStatus = "running" | "done" | "failed";

export function statusFromEvent(event: string | null): ListStatus {
  return event === "done" || event === "failed" ? event : "running";
}

/** SQL for a session's latest event, given sessions aliased as `s`. */
export const LAST_EVENT =
  "(SELECT event FROM session_events e WHERE e.session_id = s.id ORDER BY e.created_at DESC, e.rowid DESC LIMIT 1)";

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
  manifest: PackManifest | null;
}

export async function getSessionSummary(db: D1Database, sessionId: string): Promise<SessionSummary | null> {
  const row = await db
    .prepare(
      `SELECT s.id AS session_id, s.case_id, s.council, s.created_at, c.seeker, c.mode, c.title, c.brief_json, c.manifest,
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
      manifest: string | null;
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
    manifest: row.manifest ? JSON.parse(row.manifest) : null,
  };
}

export interface FollowUpRecord {
  id: string;
  sessionId: string;
  round: number;
  createdAt: string;
  seeker: string;
  /** Without its pack: only the manifest is kept. */
  followUp: Omit<FollowUp, "pack">;
  redactions: string[];
  manifest: PackManifest | null;
  council: string[];
}

/**
 * Records a follow-up round. (session_id, round) is unique, so two follow-ups
 * racing for the same round can't both start: the second insert fails.
 */
export async function recordFollowUp(
  db: D1Database,
  f: Omit<FollowUpRecord, "id" | "createdAt">,
): Promise<string> {
  const id = crypto.randomUUID();
  const { evidence, notes, question } = f.followUp;
  await db
    .prepare(
      "INSERT INTO follow_ups (id, session_id, round, created_at, seeker, brief_json, redactions, manifest, council) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(
      id,
      f.sessionId,
      f.round,
      now(),
      f.seeker,
      JSON.stringify({ round: f.round, evidence, notes, question }),
      JSON.stringify(f.redactions),
      f.manifest ? JSON.stringify(f.manifest) : null,
      JSON.stringify(f.council),
    )
    .run();
  return id;
}

export async function listFollowUps(db: D1Database, sessionId: string): Promise<FollowUpRecord[]> {
  const { results } = await db
    .prepare("SELECT * FROM follow_ups WHERE session_id = ? ORDER BY round")
    .bind(sessionId)
    .all<{
      id: string;
      session_id: string;
      round: number;
      created_at: string;
      seeker: string;
      brief_json: string;
      redactions: string;
      manifest: string | null;
      council: string;
    }>();
  return results.map((r) => ({
    id: r.id,
    sessionId: r.session_id,
    round: r.round,
    createdAt: r.created_at,
    seeker: r.seeker,
    followUp: JSON.parse(r.brief_json),
    redactions: JSON.parse(r.redactions),
    manifest: r.manifest ? JSON.parse(r.manifest) : null,
    council: JSON.parse(r.council),
  }));
}

export const VERDICTS = ["helped", "partly", "no_help", "misleading"] as const;
export type Verdict = (typeof VERDICTS)[number];
export const FOLLOWED = ["yes", "partly", "no"] as const;
export type Followed = (typeof FOLLOWED)[number];

export interface OutcomeRecord {
  id: string;
  sessionId: string;
  createdAt: string;
  outcome: string;
  verdict: Verdict | null;
  followed: Followed | null;
  credit: string[];
  recordedBy: string | null;
  decision: string | null;
}

/** Records what was decided after a council and how it turned out. Both are new rows; nothing is overwritten. */
export async function recordOutcome(
  db: D1Database,
  o: { sessionId: string; outcome: string; verdict: Verdict; followed: Followed; credit: string[]; recordedBy: string; decision?: string | null },
): Promise<string> {
  const id = crypto.randomUUID();
  const at = now();
  const stmts = [
    db
      .prepare("INSERT INTO outcomes (id, session_id, created_at, outcome, verdict, followed, credit, recorded_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, o.sessionId, at, o.outcome, o.verdict, o.followed, JSON.stringify(o.credit), o.recordedBy),
  ];
  if (o.decision) {
    stmts.push(
      db
        .prepare("INSERT INTO decisions (id, session_id, created_at, decision, reason, recorded_by) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(id, o.sessionId, at, o.decision, null, o.recordedBy),
    );
  }
  await db.batch(stmts);
  return id;
}

export async function listOutcomes(db: D1Database, sessionId: string): Promise<OutcomeRecord[]> {
  const { results } = await db
    .prepare(
      `SELECT o.id, o.session_id, o.created_at, o.outcome, o.verdict, o.followed, o.credit, o.recorded_by, d.decision
         FROM outcomes o LEFT JOIN decisions d ON d.id = o.id
        WHERE o.session_id = ? ORDER BY o.created_at, o.rowid`,
    )
    .bind(sessionId)
    .all<{
      id: string;
      session_id: string;
      created_at: string;
      outcome: string;
      verdict: Verdict | null;
      followed: Followed | null;
      credit: string | null;
      recorded_by: string | null;
      decision: string | null;
    }>();
  return results.map((r) => ({
    id: r.id,
    sessionId: r.session_id,
    createdAt: r.created_at,
    outcome: r.outcome,
    verdict: r.verdict,
    followed: r.followed,
    credit: r.credit ? JSON.parse(r.credit) : [],
    recordedBy: r.recorded_by,
    decision: r.decision,
  }));
}

export const VERDICT_LABEL: Record<Verdict, string> = {
  helped: "counsel helped",
  partly: "partly helped",
  no_help: "didn't help",
  misleading: "counsel was wrong",
};
export const FOLLOWED_LABEL: Record<Followed, string> = { yes: "followed", partly: "partly followed", no: "not followed" };

/** "followed, counsel helped": the short label for an outcome, from whatever parts it has. */
export function outcomeHead(o: Pick<OutcomeRecord, "followed" | "verdict">): string {
  return [o.followed ? FOLLOWED_LABEL[o.followed] : null, o.verdict ? VERDICT_LABEL[o.verdict] : null].filter(Boolean).join(", ");
}
