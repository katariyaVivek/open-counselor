import type { Draft, DraftQuestion, SnapshotSummary } from "@open-counselor/core";
import { recordConfigEvent } from "./config-store.js";
import { chooseCouncil } from "./counselors/registry.js";
import type { HubEnv } from "./env.js";
import { recordCase, recordSession } from "./ledger.js";
import { subpoenaInsert } from "./oversight.js";

/**
 * Inquiries: the committee examines a public repository and drafts a
 * subpoena, which the owner reads and then serves or discards. The work runs
 * in a council session (see CouncilSession's inquiry stages); this file holds
 * the ledger records and the owner's decisions.
 */

const now = () => new Date().toISOString();

export type InquiryStatus = "running" | "drafted" | "served" | "discarded" | "failed";

export interface InquiryInfo {
  id: string;
  createdAt: string;
  witness: string;
  project: string;
  repo: string;
  ref: string | null;
  concerns: string | null;
  deadline: string | null;
  status: InquiryStatus;
  /** Why it failed, from the session's last event. */
  failure: string | null;
  snapshot: Omit<SnapshotSummary, "digest"> & { digest?: SnapshotSummary["digest"] } | null;
  draft: Draft | null;
  subpoenaId: string | null;
}

type Row = {
  id: string; created_at: string; witness: string; project: string; repo: string; ref: string | null; concerns: string | null; deadline: string | null;
  snapshot: string | null; drafted: string | null; served: string | null; discarded: number | null; last_event: string | null; last_detail: string | null;
};

const SELECT = `
  SELECT i.*,
    (SELECT detail FROM inquiry_events e WHERE e.inquiry_id = i.id AND e.event = 'snapshot') AS snapshot,
    (SELECT detail FROM inquiry_events e WHERE e.inquiry_id = i.id AND e.event = 'drafted') AS drafted,
    (SELECT detail FROM inquiry_events e WHERE e.inquiry_id = i.id AND e.event = 'served') AS served,
    (SELECT 1 FROM inquiry_events e WHERE e.inquiry_id = i.id AND e.event = 'discarded') AS discarded,
    (SELECT event FROM session_events e WHERE e.session_id = i.id ORDER BY e.created_at DESC, e.rowid DESC LIMIT 1) AS last_event,
    (SELECT detail FROM session_events e WHERE e.session_id = i.id ORDER BY e.created_at DESC, e.rowid DESC LIMIT 1) AS last_detail
  FROM inquiries i`;

function toInquiry(r: Row): InquiryInfo {
  const status: InquiryStatus = r.served ? "served" : r.discarded ? "discarded" : r.drafted ? "drafted" : r.last_event === "failed" ? "failed" : "running";
  return {
    id: r.id,
    createdAt: r.created_at,
    witness: r.witness,
    project: r.project,
    repo: r.repo,
    ref: r.ref,
    concerns: r.concerns,
    deadline: r.deadline,
    status,
    failure: status === "failed" ? r.last_detail : null,
    snapshot: r.snapshot ? JSON.parse(r.snapshot) : null,
    draft: r.drafted ? (JSON.parse(r.drafted) as Draft) : null,
    subpoenaId: r.served,
  };
}

export async function getInquiry(db: D1Database, id: string): Promise<InquiryInfo | null> {
  const row = await db.prepare(`${SELECT} WHERE i.id = ?`).bind(id).first<Row>();
  return row ? toInquiry(row) : null;
}

export async function listInquiries(db: D1Database, opts: { limit?: number } = {}): Promise<InquiryInfo[]> {
  const { results } = await db.prepare(`${SELECT} ORDER BY i.created_at DESC LIMIT ?`).bind(opts.limit ?? 30).all<Row>();
  return results.map(toInquiry);
}

/** Inquiry events are unique per inquiry, so a retried step never records twice. */
export async function recordInquiryEvent(db: D1Database, inquiryId: string, event: "snapshot" | "drafted", detail: unknown): Promise<void> {
  await db
    .prepare("INSERT OR IGNORE INTO inquiry_events (id, inquiry_id, created_at, event, detail) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), inquiryId, now(), event, JSON.stringify(detail))
    .run();
}

export interface NewInquiry {
  witness: string;
  project: string;
  repo: string;
  ref: string | null;
  concerns: string | null;
  deadline: string | null;
}

/** Records the inquiry and starts its session: the runner's snapshot, then two committee rounds and the chair's draft. */
export async function startInquiry(env: HubEnv, i: NewInquiry): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const choice = await chooseCouncil(env, undefined);
  if (!choice.ok) return { ok: false, error: choice.error };
  const caseId = crypto.randomUUID();
  const id = crypto.randomUUID();
  const council = choice.council.map((c) => c.id);
  const brief = {
    kind: "review" as const,
    title: `Inquiry: ${i.project} (github.com/${i.repo})`,
    problem: i.concerns ?? "The owner gave no specific concerns: examine the project broadly.",
    question: `What should ${i.witness} be asked under oath about this repository?`,
  };
  await recordCase(env.DB, { id: caseId, seeker: "owner", mode: "hammer", brief, redactions: [], manifest: null });
  await recordSession(env.DB, { id, caseId, council });
  await env.DB.prepare("INSERT INTO inquiries (id, created_at, witness, project, repo, ref, concerns, deadline) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(id, now(), i.witness, i.project, i.repo, i.ref, i.concerns, i.deadline)
    .run();
  await recordConfigEvent(env.DB, "inquiry_started", id, { witness: i.witness, repo: i.repo });
  await env.SESSIONS.get(env.SESSIONS.idFromName(id)).start({
    sessionId: id,
    mode: "hammer",
    brief,
    council,
    specs: Object.fromEntries(choice.council.map((c) => [c.id, c.spec])),
    inquiry: { project: i.project, witness: i.witness, repo: i.repo, ref: i.ref ?? undefined, concerns: i.concerns ?? undefined },
  });
  return { ok: true, id };
}

/**
 * Serves the draft as a subpoena: the scope as the owner edited it and the
 * questions the owner kept, renumbered Q1..Qn. The subpoena and the inquiry's
 * "served" event go in one batch, and "served" is unique, so it serves once.
 */
export async function serveInquiry(
  db: D1Database,
  id: string,
  opts: { scope?: string; keep?: string[]; deadline?: string | null; witness?: string },
): Promise<{ ok: true; subpoenaId: string; witness: string } | { ok: false; error: string }> {
  const inq = await getInquiry(db, id);
  if (!inq) return { ok: false, error: "No such inquiry." };
  if (inq.status !== "drafted" || !inq.draft || !inq.snapshot) return { ok: false, error: `This inquiry is ${inq.status}, so there is nothing to serve.` };
  const keep = opts.keep ? new Set(opts.keep) : null;
  const questions: DraftQuestion[] = inq.draft.questions.filter((q) => !keep || keep.has(q.id)).map((q, n) => ({ ...q, id: `Q${n + 1}` }));
  const scope = (opts.scope ?? inq.draft.scope).trim();
  if (scope.length < 20) return { ok: false, error: "The scope needs at least 20 characters." };
  const witness = opts.witness || inq.witness;
  const subpoenaId = crypto.randomUUID();
  try {
    await db.batch([
      subpoenaInsert(db, subpoenaId, {
        witness,
        project: inq.project,
        scope,
        deadline: opts.deadline === undefined ? inq.deadline : opts.deadline,
        inquiry: { id, repo: inq.repo, sha: inq.snapshot.sha, concerns: inq.concerns, questions },
      }),
      db.prepare("INSERT INTO inquiry_events (id, inquiry_id, created_at, event, detail) VALUES (?, ?, ?, 'served', ?)").bind(crypto.randomUUID(), id, now(), subpoenaId),
    ]);
  } catch {
    return { ok: false, error: "This inquiry was already served." };
  }
  await recordConfigEvent(db, "subpoena_issued", subpoenaId, { witness, project: inq.project, repo: inq.repo, sha: inq.snapshot.sha, inquiry: id, ...(witness !== inq.witness ? { drafted_for: inq.witness } : {}) });
  return { ok: true, subpoenaId, witness };
}

export async function discardInquiry(db: D1Database, id: string): Promise<boolean> {
  const inq = await getInquiry(db, id);
  if (!inq || inq.status === "served" || inq.status === "discarded") return false;
  await db
    .prepare("INSERT OR IGNORE INTO inquiry_events (id, inquiry_id, created_at, event) VALUES (?, ?, ?, 'discarded')")
    .bind(crypto.randomUUID(), id, now())
    .run();
  await recordConfigEvent(db, "inquiry_discarded", id);
  return true;
}
