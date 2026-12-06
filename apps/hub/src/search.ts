import type { CaseBrief, CaseKind } from "@open-counselor/core";
import { LAST_EVENT, statusFromEvent, type Followed, type ListStatus, type Verdict } from "./ledger.js";

/**
 * Searching past sessions: the case, the counsel (syntheses and opinions),
 * follow-ups, decisions and outcomes. Plain LIKE matching over indexed
 * per-session lookups: fine at one owner's scale, and unlike FTS5 virtual
 * tables it keeps the database exportable.
 */

export const MAX_TERMS = 8;

/** Splits a query into terms: "quoted phrases" stay whole, other words of 2+ characters, deduplicated. */
export function parseQuery(q: string | undefined): string[] {
  if (!q) return [];
  const terms: string[] = [];
  for (const m of q.matchAll(/"([^"]+)"|(\S+)/g)) {
    // Phrases are kept as typed; bare words lose surrounding punctuation (`clis`, "Origin:").
    const t = m[1] ? m[1].trim().toLowerCase() : m[2].toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    if (t.length >= 2 && !terms.includes(t)) terms.push(t.slice(0, 80));
  }
  return terms.slice(0, MAX_TERMS);
}

const likeParam = (term: string) => `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

const CASE_TEXT = `(${["problem", "question", "context", "attempts", "constraints", "evidence"]
  .map((f) => `COALESCE(json_extract(c.brief_json, '$.${f}'), '')`)
  .join(" || ' ' || ")})`;
const FOLLOW_UP_TEXT = `(${["evidence", "notes", "question"].map((f) => `COALESCE(json_extract(f.brief_json, '$.${f}'), '')`).join(" || ' ' || ")})`;

/** Where a term can match, and how much a match there counts toward rank. */
export const FIELDS = {
  title: { weight: 5, sql: (p: string) => `c.title LIKE ${p} ESCAPE '\\'` },
  synthesis: {
    weight: 3,
    sql: (p: string) => `EXISTS (SELECT 1 FROM turns t WHERE t.session_id = s.id AND t.kind = 'synthesis' AND t.content LIKE ${p} ESCAPE '\\')`,
  },
  outcome: {
    weight: 3,
    sql: (p: string) =>
      `EXISTS (SELECT 1 FROM outcomes o LEFT JOIN decisions d ON d.id = o.id WHERE o.session_id = s.id AND (o.outcome LIKE ${p} ESCAPE '\\' OR d.decision LIKE ${p} ESCAPE '\\'))`,
  },
  case: { weight: 2, sql: (p: string) => `${CASE_TEXT} LIKE ${p} ESCAPE '\\'` },
  follow_up: {
    weight: 2,
    sql: (p: string) => `EXISTS (SELECT 1 FROM follow_ups f WHERE f.session_id = s.id AND ${FOLLOW_UP_TEXT} LIKE ${p} ESCAPE '\\')`,
  },
  opinions: {
    weight: 1,
    sql: (p: string) => `EXISTS (SELECT 1 FROM turns t WHERE t.session_id = s.id AND t.kind = 'opinion' AND t.content LIKE ${p} ESCAPE '\\')`,
  },
} as const;
export type Field = keyof typeof FIELDS;
const FIELD_NAMES = Object.keys(FIELDS) as Field[];

/** SQL true when the term bound at `param` (e.g. "?1") matches anywhere in the session's records. Used by the panel's search box. */
export function termAnywhere(param: string): string {
  return `(${FIELD_NAMES.map((f) => FIELDS[f].sql(param)).join(" OR ")})`;
}

export const likeParams = (terms: string[]) => terms.map(likeParam);

export interface SearchHit {
  sessionId: string;
  title: string;
  kind: CaseKind | null;
  mode: string;
  createdAt: string;
  seeker: string;
  status: ListStatus;
  rounds: number;
  council: string[];
  matchedIn: Field[];
  termsMatched: number;
  snippet: string | null;
  bottomLine: string | null;
  outcome: {
    verdict: Verdict | null;
    followed: Followed | null;
    outcome: string;
    decision: string | null;
    credit: string[];
    recordedBy: string | null;
    createdAt: string;
  } | null;
  outcomes: number;
}

export interface SearchOptions {
  query?: string;
  kind?: CaseKind;
  verdict?: Verdict;
  limit: number;
}

export async function searchRecords(db: D1Database, opts: SearchOptions): Promise<{ terms: string[]; hits: SearchHit[] }> {
  const terms = parseQuery(opts.query);
  const n = terms.length;
  // One column per (term, field), computed once (MATERIALIZED stops SQLite re-evaluating them per use).
  const cols = terms.flatMap((_, i) => FIELD_NAMES.map((f) => `${FIELDS[f].sql(`?${i + 1}`)} AS m${i}_${f}`));
  const anyField = (i: number) => `(${FIELD_NAMES.map((f) => `m${i}_${f}`).join(" OR ")})`;
  const hits = n ? terms.map((_, i) => anyField(i)).join(" + ") : "0";
  const score = n ? terms.flatMap((_, i) => FIELD_NAMES.map((f) => `${FIELDS[f].weight} * m${i}_${f}`)).join(" + ") : "0";
  const inField = (f: Field) => (n ? `(${terms.map((_, i) => `m${i}_${f}`).join(" OR ")})` : "0");
  const [kindP, verdictP, limitP] = [`?${n + 1}`, `?${n + 2}`, `?${n + 3}`];

  const sql = `
    WITH m AS MATERIALIZED (
      SELECT s.id, s.created_at, s.council, c.title, c.mode, c.seeker, c.brief_json,
             ${LAST_EVENT} AS last_event,
             (SELECT COALESCE(MAX(round), 1) FROM turns t WHERE t.session_id = s.id) AS rounds,
             (SELECT verdict FROM outcomes o WHERE o.session_id = s.id ORDER BY o.created_at DESC, o.rowid DESC LIMIT 1) AS verdict
             ${cols.length ? `, ${cols.join(",\n             ")}` : ""}
        FROM sessions s JOIN cases c ON c.id = s.case_id
       WHERE (${kindP} IS NULL OR json_extract(c.brief_json, '$.kind') = ${kindP})
    )
    SELECT id, created_at, council, title, mode, seeker, brief_json, last_event, rounds, verdict,
           ${hits} AS hits, ${score} AS score,
           ${FIELD_NAMES.map((f) => `${inField(f)} AS in_${f}`).join(", ")}
      FROM m
     WHERE (${verdictP} IS NULL OR verdict = ${verdictP})
       ${n ? "AND hits > 0" : ""}
     ORDER BY hits DESC, score DESC, created_at DESC
     LIMIT ${limitP}`;

  type Row = {
    id: string;
    created_at: string;
    council: string;
    title: string;
    mode: string;
    seeker: string;
    brief_json: string;
    last_event: string | null;
    rounds: number;
    verdict: Verdict | null;
    hits: number;
    score: number;
  } & Record<`in_${Field}`, number>;
  const { results } = await db
    .prepare(sql)
    .bind(...likeParams(terms), opts.kind ?? null, opts.verdict ?? null, opts.limit)
    .all<Row>();
  if (!results.length) return { terms, hits: [] };

  const ids = results.map((r) => r.id);
  const marks = ids.map(() => "?").join(", ");
  const [syntheses, outcomes] = await db.batch<
    | { session_id: string; content: string }
    | {
        session_id: string;
        created_at: string;
        outcome: string;
        verdict: Verdict | null;
        followed: Followed | null;
        credit: string | null;
        recorded_by: string | null;
        decision: string | null;
      }
  >([
    db
      .prepare(`SELECT session_id, content FROM turns WHERE kind = 'synthesis' AND session_id IN (${marks}) ORDER BY round DESC`)
      .bind(...ids),
    db
      .prepare(
        `SELECT o.session_id, o.created_at, o.outcome, o.verdict, o.followed, o.credit, o.recorded_by, d.decision
           FROM outcomes o LEFT JOIN decisions d ON d.id = o.id
          WHERE o.session_id IN (${marks}) ORDER BY o.created_at DESC, o.rowid DESC`,
      )
      .bind(...ids),
  ]);
  const latestSynthesis = new Map<string, string>();
  for (const r of syntheses.results as Array<{ session_id: string; content: string }>) {
    if (!latestSynthesis.has(r.session_id)) latestSynthesis.set(r.session_id, r.content);
  }
  type OutcomeRow = Exclude<(typeof outcomes.results)[number], { content: string }> & { created_at: string };
  const byOutcome = new Map<string, OutcomeRow[]>();
  for (const r of outcomes.results as OutcomeRow[]) byOutcome.set(r.session_id, [...(byOutcome.get(r.session_id) ?? []), r]);

  return {
    terms,
    hits: results.map((r) => {
      const brief = JSON.parse(r.brief_json) as CaseBrief;
      const synthesis = latestSynthesis.get(r.id) ?? null;
      const outs = byOutcome.get(r.id) ?? [];
      const latest = outs[0];
      const caseText = [brief.problem, brief.question, brief.context, brief.attempts, brief.constraints, brief.evidence].filter(Boolean).join(" ");
      return {
        sessionId: r.id,
        title: r.title,
        kind: brief.kind ?? null,
        mode: r.mode,
        createdAt: r.created_at,
        seeker: r.seeker,
        status: statusFromEvent(r.last_event),
        rounds: r.rounds,
        council: JSON.parse(r.council),
        matchedIn: FIELD_NAMES.filter((f) => r[`in_${f}`]),
        termsMatched: r.hits,
        snippet: snippet(terms, [r.title, caseText, synthesis ?? "", ...outs.map((o) => `${o.decision ?? ""} ${o.outcome}`)]),
        bottomLine: synthesis ? bottomLine(synthesis) : null,
        outcome: latest
          ? {
              verdict: latest.verdict,
              followed: latest.followed,
              outcome: latest.outcome,
              decision: latest.decision,
              credit: latest.credit ? JSON.parse(latest.credit) : [],
              recordedBy: latest.recorded_by,
              createdAt: latest.created_at,
            }
          : null,
        outcomes: outs.length,
      };
    }),
  };
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** The synthesis's "Bottom line" section, or its opening when it has none. */
export function bottomLine(synthesis: string): string {
  // "**Bottom line**", "**Bottom line:**", "5. **Bottom line**" or a "## Bottom line" heading.
  const m = /(?:\*\*Bottom line:?\*\*|^#{1,6}\s*(?:\d+\.\s*)?Bottom line)\s*:?\s*([\s\S]*?)(?=\n\s*\n|\n\s*(?:\d+\.\s*)?\*\*|\n#{1,6}\s|(?![\s\S]))/im.exec(synthesis);
  const text = oneLine(m?.[1] || synthesis);
  return text.length > 400 ? `${text.slice(0, 400)}…` : text;
}

/** Text around the first term found, searching the given texts in order. */
export function snippet(terms: string[], texts: string[], radius = 80): string | null {
  for (const raw of texts) {
    const text = oneLine(raw);
    const lower = text.toLowerCase();
    for (const t of terms) {
      const at = lower.indexOf(t);
      if (at < 0) continue;
      const start = Math.max(0, at - radius);
      const end = Math.min(text.length, at + t.length + radius);
      return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
    }
  }
  return null;
}
