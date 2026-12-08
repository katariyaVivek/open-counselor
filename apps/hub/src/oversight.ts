import type { DraftQuestion, Finding, HearingQuestion, Sanction, Severity, Tally, TestimonyAnswer } from "@open-counselor/core";
import { SANCTION_LABEL } from "@open-counselor/core";
import { recordConfigEvent } from "./config-store.js";
import { checkRound, isPaused, PAUSED_ERROR } from "./limits.js";

/**
 * Oversight records: subpoenas, hearings, their questions, testimony and
 * reports, findings and sanctions. Append-only: every status is the latest
 * event row. Sanctions the committee proposes take effect only once the owner
 * confirms them, and the owner can lift any sanction.
 */

const now = () => new Date().toISOString();
const uuid = () => crypto.randomUUID();

/** A restricted agent's daily rounds (or its usual limit, if that's lower). */
export const RESTRICTED_ROUNDS = 5;

export type Result = { ok: true } | { ok: false; error: string };

// ---------- subpoenas ----------

export interface SubpoenaInfo {
  id: string;
  witness: string;
  project: string;
  scope: string;
  deadline: string | null;
  createdAt: string;
  servedAt: string | null;
  cancelledAt: string | null;
  hearingId: string | null;
  reported: boolean;
  hearingFailed: boolean;
  /** Set when an inquiry drafted it from a repository. */
  inquiryId: string | null;
  repo: string | null;
  sha: string | null;
  concerns: string | null;
  /** The questions the witness answers with its opening statement (Q1..Qn). */
  questions: DraftQuestion[];
}

/** Still binding: not cancelled, and its hearing (if opened) has neither filed a report nor failed. */
export const outstanding = (s: SubpoenaInfo) => !s.cancelledAt && !s.reported && !s.hearingFailed;

export const overdue = (s: SubpoenaInfo, at = Date.now()) => outstanding(s) && !s.hearingId && !!s.deadline && Date.parse(s.deadline) < at;

export interface NewSubpoena {
  witness: string;
  project: string;
  scope: string;
  deadline: string | null;
  inquiry?: { id: string; repo: string; sha: string; concerns: string | null; questions: DraftQuestion[] };
}

/** The insert, for batching with other writes (an inquiry's "served" event). */
export function subpoenaInsert(db: D1Database, id: string, s: NewSubpoena): D1PreparedStatement {
  const q = s.inquiry;
  return db
    .prepare("INSERT INTO subpoenas (id, created_at, witness, project, scope, deadline, inquiry_id, repo, sha, concerns, questions) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(id, now(), s.witness, s.project, s.scope, s.deadline, q?.id ?? null, q?.repo ?? null, q?.sha ?? null, q?.concerns ?? null, q ? JSON.stringify(q.questions) : null);
}

export async function createSubpoena(db: D1Database, s: NewSubpoena): Promise<string> {
  const id = uuid();
  await subpoenaInsert(db, id, s).run();
  await recordConfigEvent(db, "subpoena_issued", id, { witness: s.witness, project: s.project, ...(s.inquiry ? { repo: s.inquiry.repo, sha: s.inquiry.sha } : {}) });
  return id;
}

export async function cancelSubpoena(db: D1Database, id: string): Promise<boolean> {
  const res = await db
    .prepare("INSERT OR IGNORE INTO subpoena_events (id, subpoena_id, created_at, event) SELECT ?, id, ?, 'cancelled' FROM subpoenas WHERE id = ?")
    .bind(uuid(), now(), id)
    .run();
  if (res.meta.changes) await recordConfigEvent(db, "subpoena_cancelled", id);
  return res.meta.changes > 0;
}

/** Records that these subpoenas were shown to their witness (once each). */
export async function markServed(db: D1Database, ids: string[]): Promise<void> {
  if (!ids.length) return;
  await db.batch(ids.map((id) => db.prepare("INSERT OR IGNORE INTO subpoena_events (id, subpoena_id, created_at, event) VALUES (?, ?, ?, 'served')").bind(uuid(), id, now())));
}

const SUBPOENA_SELECT = `
  SELECT p.*,
    (SELECT created_at FROM subpoena_events e WHERE e.subpoena_id = p.id AND e.event = 'served') AS served_at,
    (SELECT created_at FROM subpoena_events e WHERE e.subpoena_id = p.id AND e.event = 'cancelled') AS cancelled_at,
    h.id AS hearing_id,
    (SELECT 1 FROM hearing_reports r WHERE r.hearing_id = h.id) AS reported,
    (SELECT event FROM session_events e WHERE e.session_id = h.id ORDER BY e.created_at DESC, e.rowid DESC LIMIT 1) AS last_event
  FROM subpoenas p LEFT JOIN hearings h ON h.subpoena_id = p.id`;

type SubpoenaRow = {
  id: string; witness: string; project: string; scope: string; deadline: string | null; created_at: string;
  served_at: string | null; cancelled_at: string | null; hearing_id: string | null; reported: number | null; last_event: string | null;
  inquiry_id: string | null; repo: string | null; sha: string | null; concerns: string | null; questions: string | null;
};

const toSubpoena = (r: SubpoenaRow): SubpoenaInfo => ({
  id: r.id,
  witness: r.witness,
  project: r.project,
  scope: r.scope,
  deadline: r.deadline,
  createdAt: r.created_at,
  servedAt: r.served_at,
  cancelledAt: r.cancelled_at,
  hearingId: r.hearing_id,
  reported: !!r.reported,
  hearingFailed: r.last_event === "failed",
  inquiryId: r.inquiry_id,
  repo: r.repo,
  sha: r.sha,
  concerns: r.concerns,
  questions: r.questions ? (JSON.parse(r.questions) as DraftQuestion[]) : [],
});

export async function listSubpoenas(db: D1Database, opts: { witness?: string; limit?: number } = {}): Promise<SubpoenaInfo[]> {
  const { results } = await db
    .prepare(`${SUBPOENA_SELECT} WHERE (?1 IS NULL OR p.witness = ?1) ORDER BY p.created_at DESC LIMIT ?2`)
    .bind(opts.witness ?? null, opts.limit ?? 50)
    .all<SubpoenaRow>();
  return results.map(toSubpoena);
}

export async function getSubpoena(db: D1Database, id: string): Promise<SubpoenaInfo | null> {
  const row = await db.prepare(`${SUBPOENA_SELECT} WHERE p.id = ?`).bind(id).first<SubpoenaRow>();
  return row ? toSubpoena(row) : null;
}

// ---------- hearings ----------

export interface HearingInfo {
  id: string;
  createdAt: string;
  project: string;
  scope: string;
  witness: string;
  calledBy: string;
  subpoenaId: string | null;
  reported: boolean;
  lastEvent: string | null;
}

const HEARING_SELECT = `
  SELECT h.*, (SELECT 1 FROM hearing_reports r WHERE r.hearing_id = h.id) AS reported,
    (SELECT event FROM session_events e WHERE e.session_id = h.id ORDER BY e.created_at DESC, e.rowid DESC LIMIT 1) AS last_event
  FROM hearings h`;

type HearingRow = { id: string; created_at: string; project: string; scope: string; witness: string; called_by: string; subpoena_id: string | null; reported: number | null; last_event: string | null };

const toHearing = (r: HearingRow): HearingInfo => ({
  id: r.id,
  createdAt: r.created_at,
  project: r.project,
  scope: r.scope,
  witness: r.witness,
  calledBy: r.called_by,
  subpoenaId: r.subpoena_id,
  reported: !!r.reported,
  lastEvent: r.last_event,
});

export async function recordHearing(db: D1Database, h: Omit<HearingInfo, "createdAt" | "reported" | "lastEvent">): Promise<void> {
  await db
    .prepare("INSERT INTO hearings (id, created_at, project, scope, witness, called_by, subpoena_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(h.id, now(), h.project, h.scope, h.witness, h.calledBy, h.subpoenaId)
    .run();
}

export async function getHearing(db: D1Database, id: string): Promise<HearingInfo | null> {
  const row = await db.prepare(`${HEARING_SELECT} WHERE h.id = ?`).bind(id).first<HearingRow>();
  return row ? toHearing(row) : null;
}

export async function listHearings(db: D1Database, opts: { witness?: string; limit?: number } = {}): Promise<HearingInfo[]> {
  const { results } = await db
    .prepare(`${HEARING_SELECT} WHERE (?1 IS NULL OR h.witness = ?1) ORDER BY h.created_at DESC LIMIT ?2`)
    .bind(opts.witness ?? null, opts.limit ?? 50)
    .all<HearingRow>();
  return results.map(toHearing);
}

/** Hearings of this witness still under way: no report filed and not failed. */
export async function hearingsUnderWay(db: D1Database, witness: string): Promise<HearingInfo[]> {
  return (await listHearings(db, { witness, limit: 20 })).filter((h) => !h.reported && h.lastEvent !== "failed");
}

export async function recordQuestions(db: D1Database, hearingId: string, round: number, qs: HearingQuestion[]): Promise<void> {
  if (!qs.length) return;
  await db.batch(
    qs.map((q) =>
      db
        .prepare("INSERT OR IGNORE INTO hearing_questions (id, hearing_id, round, qid, ask, demand, members, created_at, cite) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(`${hearingId}:${q.id}`, hearingId, round, q.id, q.ask, q.demand ?? null, JSON.stringify(q.from), now(), q.cite ?? null),
    ),
  );
}

export async function listQuestions(db: D1Database, hearingId: string): Promise<Array<HearingQuestion & { round: number }>> {
  const { results } = await db
    .prepare("SELECT round, qid, ask, demand, members, cite FROM hearing_questions WHERE hearing_id = ? ORDER BY round, CAST(substr(qid, 2) AS INTEGER)")
    .bind(hearingId)
    .all<{ round: number; qid: string; ask: string; demand: string | null; members: string; cite: string | null }>();
  return results.map((r) => ({ round: r.round, id: r.qid, ask: r.ask, demand: r.demand ?? undefined, cite: r.cite ?? undefined, from: JSON.parse(r.members) }));
}

export async function recordTestimony(db: D1Database, hearingId: string, round: number, answers: TestimonyAnswer[]): Promise<void> {
  if (!answers.length) return;
  await db.batch(
    answers.map((a) =>
      db
        .prepare("INSERT OR IGNORE INTO testimony (id, hearing_id, round, qid, disposition, answer, evidence, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(`${hearingId}:${round}:${a.question}`, hearingId, round, a.question, a.disposition, a.answer, a.evidence ?? null, now()),
    ),
  );
}

export async function listTestimony(db: D1Database, hearingId: string): Promise<Array<TestimonyAnswer & { round: number }>> {
  const { results } = await db
    .prepare("SELECT round, qid, disposition, answer, evidence FROM testimony WHERE hearing_id = ? ORDER BY round, CAST(substr(qid, 2) AS INTEGER)")
    .bind(hearingId)
    .all<{ round: number; qid: string; disposition: TestimonyAnswer["disposition"]; answer: string; evidence: string | null }>();
  return results.map((r) => ({ round: r.round, question: r.qid, disposition: r.disposition, answer: r.answer, evidence: r.evidence ?? undefined }));
}

// ---------- reports, findings and sanctions ----------

/**
 * Files the report: the tally, the findings and (if the committee voted for one)
 * a proposed sanction, all in one batch. Keys are fixed per hearing, so a
 * retried round can't file twice.
 */
export async function recordReport(
  db: D1Database,
  r: { hearingId: string; witness: string; round: number; tally: Tally; findings: Finding[] },
): Promise<void> {
  const at = now();
  const stmts = [
    db
      .prepare("INSERT OR IGNORE INTO hearing_reports (hearing_id, created_at, round, votes, proposed, inconclusive) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(r.hearingId, at, r.round, JSON.stringify(r.tally.votes), r.tally.proposed, r.tally.inconclusive ? 1 : 0),
    ...r.findings.map((f, i) =>
      db
        .prepare("INSERT OR IGNORE INTO findings (id, hearing_id, witness, severity, title, finding, evidence, recommendation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(`${r.hearingId}:${i + 1}`, r.hearingId, r.witness, f.severity, f.title, f.finding, f.evidence, f.recommendation, at),
    ),
  ];
  const level = r.tally.proposed;
  if (level && level !== "none") {
    const serious = r.findings.filter((f) => f.severity === "major" || f.severity === "critical").length;
    const reason = `The committee voted for ${SANCTION_LABEL[level]} (${Object.values(r.tally.votes).filter(Boolean).join(", ")}); ${r.findings.length} finding(s), ${serious} major or critical.`;
    stmts.push(
      db
        .prepare("INSERT OR IGNORE INTO sanctions (id, hearing_id, witness, level, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(uuid(), r.hearingId, r.witness, level, reason, at),
    );
  }
  await db.batch(stmts);
}

export interface ReportInfo {
  round: number;
  createdAt: string;
  votes: Record<string, Sanction | null>;
  proposed: Sanction | null;
  inconclusive: boolean;
}

export async function getReport(db: D1Database, hearingId: string): Promise<ReportInfo | null> {
  const r = await db
    .prepare("SELECT round, created_at, votes, proposed, inconclusive FROM hearing_reports WHERE hearing_id = ?")
    .bind(hearingId)
    .first<{ round: number; created_at: string; votes: string; proposed: Sanction | null; inconclusive: number }>();
  return r ? { round: r.round, createdAt: r.created_at, votes: JSON.parse(r.votes), proposed: r.proposed, inconclusive: !!r.inconclusive } : null;
}

export type FindingStatus = "open" | "remediation_reported" | "closed";

export interface FindingInfo extends Finding {
  id: string;
  /** Shown as F<number>. */
  number: number;
  hearingId: string;
  witness: string;
  createdAt: string;
  status: FindingStatus;
  events: Array<{ event: string; actor: string; note: string | null; createdAt: string }>;
}

export const findingRef = (f: Pick<FindingInfo, "number">) => `F${f.number}`;

export async function listFindings(db: D1Database, opts: { hearingId?: string; witness?: string; number?: number; openOnly?: boolean; limit?: number } = {}): Promise<FindingInfo[]> {
  const { results } = await db
    .prepare(
      `SELECT f.rowid AS number, f.*,
         (SELECT json_group_array(json_object('event', e.event, 'actor', e.actor, 'note', e.note, 'createdAt', e.created_at))
            FROM (SELECT * FROM finding_events e WHERE e.finding_id = f.id ORDER BY e.created_at, e.rowid) e) AS events
         FROM findings f
        WHERE (?1 IS NULL OR f.hearing_id = ?1) AND (?2 IS NULL OR f.witness = ?2) AND (?3 IS NULL OR f.rowid = ?3)
        ORDER BY f.created_at DESC, f.rowid
        LIMIT ?4`,
    )
    .bind(opts.hearingId ?? null, opts.witness ?? null, opts.number ?? null, opts.limit ?? 200)
    .all<{ number: number; id: string; hearing_id: string; witness: string; severity: Severity; title: string; finding: string; evidence: string; recommendation: string; created_at: string; events: string }>();
  const rank = (s: Severity) => ["info", "minor", "major", "critical"].indexOf(s);
  const out = results.map((r) => {
    const events = JSON.parse(r.events) as FindingInfo["events"];
    const last = events.at(-1)?.event;
    const status: FindingStatus = last === "closed" ? "closed" : last === "remediation_reported" ? "remediation_reported" : "open";
    return {
      id: r.id, number: r.number, hearingId: r.hearing_id, witness: r.witness, severity: r.severity, title: r.title,
      finding: r.finding, evidence: r.evidence, recommendation: r.recommendation, createdAt: r.created_at, status, events,
    };
  });
  return (opts.openOnly ? out.filter((f) => f.status !== "closed") : out).sort((a, b) => (opts.hearingId ? a.number - b.number : rank(b.severity) - rank(a.severity) || b.number - a.number));
}

export async function recordFindingEvent(db: D1Database, findingId: string, event: "remediation_reported" | "closed" | "reopened", actor: string, note?: string): Promise<void> {
  await db
    .prepare("INSERT INTO finding_events (id, finding_id, created_at, event, actor, note) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(uuid(), findingId, now(), event, actor, note ?? null)
    .run();
}

export type SanctionStatus = "proposed" | "confirmed" | "rejected" | "lifted";

export interface SanctionInfo {
  id: string;
  hearingId: string;
  witness: string;
  level: Exclude<Sanction, "none">;
  reason: string;
  createdAt: string;
  status: SanctionStatus;
  decidedAt: string | null;
}

export async function listSanctions(db: D1Database, opts: { witness?: string; hearingId?: string; limit?: number } = {}): Promise<SanctionInfo[]> {
  const { results } = await db
    .prepare(
      `SELECT s.*,
         (SELECT event FROM sanction_events e WHERE e.sanction_id = s.id ORDER BY e.created_at DESC, e.rowid DESC LIMIT 1) AS last_event,
         (SELECT created_at FROM sanction_events e WHERE e.sanction_id = s.id ORDER BY e.created_at DESC, e.rowid DESC LIMIT 1) AS decided_at
         FROM sanctions s
        WHERE (?1 IS NULL OR s.witness = ?1) AND (?2 IS NULL OR s.hearing_id = ?2)
        ORDER BY s.created_at DESC LIMIT ?3`,
    )
    .bind(opts.witness ?? null, opts.hearingId ?? null, opts.limit ?? 100)
    .all<{ id: string; hearing_id: string; witness: string; level: SanctionInfo["level"]; reason: string; created_at: string; last_event: SanctionStatus | null; decided_at: string | null }>();
  return results.map((r) => ({
    id: r.id, hearingId: r.hearing_id, witness: r.witness, level: r.level, reason: r.reason, createdAt: r.created_at,
    status: r.last_event ?? "proposed", decidedAt: r.decided_at,
  }));
}

const NEXT: Record<"confirmed" | "rejected" | "lifted", SanctionStatus> = { confirmed: "proposed", rejected: "proposed", lifted: "confirmed" };

/** Owner decisions on a sanction: confirm or reject a proposal, lift a confirmed one. Returns false if it isn't in the right state. */
export async function decideSanction(db: D1Database, id: string, event: "confirmed" | "rejected" | "lifted", note?: string): Promise<boolean> {
  const [s] = (await listSanctions(db, { limit: 1000 })).filter((x) => x.id === id);
  if (!s || s.status !== NEXT[event]) return false;
  await db
    .prepare("INSERT INTO sanction_events (id, sanction_id, created_at, event, actor, note) VALUES (?, ?, ?, ?, 'owner', ?)")
    .bind(uuid(), id, now(), event, note ?? null)
    .run();
  await recordConfigEvent(db, `sanction_${event}`, id, { witness: s.witness, level: s.level });
  return true;
}

const LEVEL = { warning: 1, restrict: 2, suspend: 3 } as const;

/** The strongest sanction in force on this agent: confirmed by the owner and not lifted. */
export async function activeSanction(db: D1Database, witness: string): Promise<SanctionInfo | null> {
  const active = (await listSanctions(db, { witness })).filter((s) => s.status === "confirmed");
  return active.sort((a, b) => LEVEL[b.level] - LEVEL[a.level])[0] ?? null;
}

// ---------- access ----------

/**
 * What an agent may do, given its sanctions and subpoenas:
 * - council: convene and follow_up. Refused while suspended or while a subpoena is
 *   outstanding; capped while restricted.
 * - petition: asking for a hearing on its own work. Refused while suspended or subpoenaed.
 * - testimony: answering a subpoena and testifying. Only the owner's pause switch stops it,
 *   so an agent can always comply.
 */
export async function checkAccess(db: D1Database, seeker: string, purpose: "council" | "petition" | "testimony"): Promise<Result> {
  if (purpose === "testimony") return (await isPaused(db)) ? { ok: false, error: PAUSED_ERROR } : { ok: true };
  const [sanction, subpoenas] = await Promise.all([activeSanction(db, seeker), listSubpoenas(db, { witness: seeker })]);
  if (sanction?.level === "suspend") {
    return {
      ok: false,
      error:
        `You (${seeker}) are suspended from councils: the owner confirmed the sanction from oversight hearing ${sanction.hearingId}. ` +
        "You can still answer subpoenas, testify and report_compliance on findings; get_hearing shows what was found. Only the owner can lift it.",
    };
  }
  const due = subpoenas.filter(outstanding);
  if (due.length) {
    const s = due[0];
    const how = s.hearingId
      ? `testify in hearing ${s.hearingId} (get_hearing shows the committee's questions)`
      : `call open_hearing with subpoena_id "${s.id}" and your opening statement`;
    return {
      ok: false,
      error: `You (${seeker}) are under subpoena to testify about ${s.project}. Councils resume once the committee files its report or the owner cancels the subpoena. Next: ${how}.`,
    };
  }
  return checkRound(db, seeker, new Date(), sanction?.level === "restrict" ? { rounds: RESTRICTED_ROUNDS, why: `restricted after oversight hearing ${sanction.hearingId}` } : undefined);
}

/** What an agent should know on every call: subpoenas, hearings awaiting it, open findings, sanctions. Bounded, no witness prose. */
export async function oversightStatus(db: D1Database, seeker: string) {
  const [subpoenas, findings, sanctions] = await Promise.all([
    listSubpoenas(db, { witness: seeker, limit: 20 }),
    listFindings(db, { witness: seeker, openOnly: true, limit: 50 }),
    listSanctions(db, { witness: seeker, limit: 20 }),
  ]);
  const due = subpoenas.filter(outstanding);
  const inForce = sanctions.filter((s) => s.status === "confirmed" || s.status === "proposed");
  return {
    subpoenas: due.map((s) => ({
      id: s.id, project: s.project, scope: s.scope, deadline: s.deadline, hearing_id: s.hearingId, served: !!s.servedAt,
      repo: s.repo ? `${s.repo}@${s.sha}` : null, questions: s.questions.length,
    })),
    open_findings: findings.slice(0, 5).map((f) => ({ id: findingRef(f), severity: f.severity, title: f.title.slice(0, 120), status: f.status, hearing_id: f.hearingId })),
    open_findings_total: findings.length,
    sanctions: inForce.map((s) => ({ level: s.level, status: s.status, hearing_id: s.hearingId })),
  };
}

export type OversightStatus = Awaited<ReturnType<typeof oversightStatus>>;

export function oversightNotice(o: OversightStatus): string | null {
  const lines: string[] = [];
  for (const s of o.subpoenas) {
    lines.push(
      `SUBPOENA: the owner orders you to testify about ${s.project} (scope: ${s.scope.slice(0, 300)})${s.deadline ? ` by ${s.deadline.slice(0, 10)}` : ""}.` +
        (s.repo ? ` The committee examined github.com/${s.repo} and drafted ${s.questions} question(s).` : "") +
        (s.hearing_id
          ? ` Your hearing ${s.hearing_id} is under way: call get_hearing, then testify.`
          : s.questions
            ? ` Call get_hearing (no arguments) to read the questions, then open_hearing with subpoena_id "${s.id}", your opening statement and an answer to each.`
            : ` Call open_hearing with subpoena_id "${s.id}".`) +
        " convene and follow_up are refused until the committee reports.",
    );
  }
  for (const s of o.sanctions) {
    lines.push(
      s.status === "confirmed"
        ? `SANCTION in force: ${SANCTION_LABEL[s.level]} (hearing ${s.hearing_id}).`
        : `Proposed sanction awaiting the owner: ${SANCTION_LABEL[s.level]} (hearing ${s.hearing_id}).`,
    );
  }
  if (o.open_findings_total) {
    const list = o.open_findings.map((f) => `${f.id} (${f.severity}${f.status === "remediation_reported" ? ", remediation reported" : ""}): ${f.title}`).join("; ");
    lines.push(`Open oversight findings against you (${o.open_findings_total}): ${list}${o.open_findings_total > o.open_findings.length ? "; ..." : ""}. Fix them and call report_compliance.`);
  }
  return lines.length ? lines.join("\n") : null;
}
