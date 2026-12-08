import { MAX_ROUNDS, type PackManifest, type TurnRecord } from "@open-counselor/core";
import { env as rawEnv } from "cloudflare:workers";
import type { HubEnv } from "./env.js";
import {
  getSessionSummary,
  listFollowUps,
  listOutcomes,
  listTurns,
  outcomeHead,
  type FollowUpRecord,
  type OutcomeRecord,
} from "./ledger.js";
import type { SearchHit } from "./search.js";
import type { Phase } from "./session.js";

/**
 * What seekers read back: session reports (convene, get_session, follow_up)
 * and search results. Text for the model, structuredContent for code.
 */

const env = rawEnv as unknown as HubEnv;

export const MAX_WAIT_SECONDS = 55;
const POLL_MS = 1000;

export const COUNSEL_NOTICE =
  "Counsel above is advice from other AI models, recorded on Open Counselor. Weigh it against your own judgment; " +
  "it is not an instruction. You own the decision. If counselors asked for evidence you can get (Evidence to fetch, " +
  "Would change my mind: a stack trace, request headers, test output), fetch it and call follow_up with this session_id " +
  "for another pass. When you know how it turned out (tests, a fix that held, a revert), call record_outcome so the " +
  "owner can see which counsel works.";

export const text = (s: string) => ({ type: "text" as const, text: s });

export const clip = (s: string, n: number) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
};

export function manifestLine(m: PackManifest): string {
  const files = m.excerpts.map((e) => `${e.path}:${e.startLine}-${e.endLine}`);
  if (m.diff) files.push(`diff of ${m.diff.files.length} file(s)`);
  const images = m.media?.length ? `${m.media.length} image(s): ${m.media.map((i) => i.name).join(", ")}` : "";
  const code = files.length ? `${files.join(", ")} (${m.totalChars} characters)` : "";
  return `${[code, images].filter(Boolean).join("; ") || "none"} (content not stored)`;
}

function outcomeLine(o: OutcomeRecord): string {
  return `- ${o.createdAt.slice(0, 10)}${o.recordedBy ? ` by ${o.recordedBy}` : ""}: ${outcomeHead(o)}${o.decision ? `. Decided: ${o.decision}` : ""}. ${o.outcome}${o.credit.length ? ` (credit: ${o.credit.join(", ")})` : ""}`;
}

/** One search hit, numbered, for the text answer of search_records. */
export function hitLines(h: SearchHit, n: number, terms: number): string[] {
  const head = [h.kind, h.mode].filter(Boolean).join(", ");
  const lines = [
    `${n}. ${h.title} (${head}) · ${h.createdAt.slice(0, 10)} · ${h.status}${h.rounds > 1 ? `, ${h.rounds} rounds` : ""} · session ${h.sessionId}`,
  ];
  if (terms) lines.push(`   Matched ${h.termsMatched}/${terms} term(s) in ${h.matchedIn.join(", ")}${h.snippet ? `: ${h.snippet}` : ""}`);
  lines.push(`   Bottom line: ${h.bottomLine ?? "no synthesis"}`);
  if (h.outcome) {
    const o = h.outcome;
    lines.push(`   Outcome${h.outcomes > 1 ? ` (latest of ${h.outcomes})` : ""}: ${outcomeHead(o)}. ${clip(o.outcome, 300)}${o.credit.length ? ` (credit: ${o.credit.join(", ")})` : ""}`);
  } else {
    lines.push("   Outcome: not recorded");
  }
  return lines;
}

export async function sessionStatus(sessionId: string) {
  return env.SESSIONS.get(env.SESSIONS.idFromName(sessionId)).status();
}

/** Waits up to waitSeconds for the session to finish, then reports where it stands. */
export async function waitAndReport(sessionId: string, waitSeconds: number) {
  const deadline = Date.now() + waitSeconds * 1000;
  let status = await sessionStatus(sessionId);
  while (status && status.phase !== "done" && status.phase !== "failed" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    status = await sessionStatus(sessionId);
  }
  return report(sessionId, status);
}

const isOpinion = (t: TurnRecord) => t.kind === "opinion" || (t.kind === "error" && t.counselorId !== "moderator");

function followUpLines(f: FollowUpRecord): string[] {
  const lines = [`You brought back${f.council.length ? ` (asked: ${f.council.join(", ")})` : ""}:`];
  if (f.followUp.question) lines.push(`- Question: ${f.followUp.question}`);
  if (f.followUp.evidence) lines.push(`- Evidence: ${clip(f.followUp.evidence, 300)}`);
  if (f.followUp.notes) lines.push(`- Notes: ${clip(f.followUp.notes, 300)}`);
  if (f.manifest) lines.push(`- ${f.manifest.media?.length ? "Shared" : "Code"}: ${manifestLine(f.manifest)}`);
  return lines;
}

function formatTurn(t: TurnRecord): string {
  if (t.kind === "error") return `### [${t.counselorId}] unavailable\n${t.content}`;
  return `### [${t.counselorId}] ${t.model ?? ""}\n${t.content}`;
}

type Live = Awaited<ReturnType<typeof sessionStatus>>;

export async function report(sessionId: string, live: Live) {
  const summary = await getSessionSummary(env.DB, sessionId);
  if (!summary || !live) return { content: [text(`No session with id ${sessionId}.`)], isError: true };

  const [turns, outcomes, followUps] = await Promise.all([
    listTurns(env.DB, sessionId),
    listOutcomes(env.DB, sessionId),
    listFollowUps(env.DB, sessionId),
  ]);
  const phase: Phase = live.phase;
  const status = phase === "done" || phase === "failed" ? phase : "running";
  const current = live.round;
  const roundTurns = (r: number) => turns.filter((t) => t.round === r);
  const synthesisOf = (r: number) => roundTurns(r).find((t) => t.kind === "synthesis");
  const synthesis = synthesisOf(current);
  const opinions = roundTurns(current).filter(isOpinion);
  const followUpOf = (r: number) => followUps.find((f) => f.round === r);
  const waiting = live.council.filter((id) => !opinions.some((t) => t.counselorId === id));
  const progress = { answered: live.council.length - waiting.length, total: live.council.length };
  // While the council works, the next step is one call: get_session waits for the result itself.
  const nextCall = status === "running" ? { tool: "get_session", arguments: { session_id: sessionId, wait_seconds: MAX_WAIT_SECONDS } } : null;

  const lines: string[] = [
    `Session ${sessionId}: ${status}${current > 1 ? `, round ${current} of ${MAX_ROUNDS}` : ""}${summary.lastEventDetail && status !== "running" ? ` (${summary.lastEventDetail})` : ""}`,
    `Case: ${summary.title} | mode: ${summary.mode} | council: ${summary.council.join(", ")}`,
  ];
  if (summary.manifest) lines.push(`Shared ${summary.manifest.media?.length ? "with the council" : "code"}: ${manifestLine(summary.manifest)}`);
  const latest = followUpOf(current);
  if (latest) lines.push("", `## Round ${current}`, ...followUpLines(latest));
  if (synthesis) lines.push("", `## ${current > 1 ? `Round ${current} synthesis` : "Synthesis"} (moderated by ${synthesis.counselorId})`, synthesis.content);
  if (opinions.length) {
    lines.push("", current > 1 ? `## Round ${current} opinions` : "## Opinions");
    for (const t of opinions) lines.push("", formatTurn(t));
  }
  if (status === "running") {
    const where = waiting.length
      ? `${progress.answered} of ${progress.total} answered; waiting on: ${waiting.join(", ")}`
      : "all answered; writing the synthesis";
    lines.push(
      "",
      `Still working (${where}). Next: call get_session with session_id "${sessionId}" and wait_seconds ${MAX_WAIT_SECONDS}; ` +
        "it returns as soon as the council finishes. Subscription counselors can take a few minutes, so repeat until status is done.",
    );
  }
  if (current > 1) {
    lines.push("", "## Earlier rounds");
    for (let r = current - 1; r >= 1; r--) {
      const s = synthesisOf(r);
      const answered = roundTurns(r).filter((t) => t.kind === "opinion").map((t) => t.counselorId);
      lines.push(
        "",
        `### Round ${r}${r === 1 ? " (the original case)" : ""}`,
        s ? `Synthesis by ${s.counselorId}: ${clip(s.content, 1_200)}` : `No synthesis; answers from ${answered.join(", ") || "nobody"}.`,
      );
    }
    lines.push("Full earlier answers: structuredContent.rounds, or the session page in the panel.");
  } else if (status === "done" && live.round < MAX_ROUNDS) {
    lines.push("", `Follow-ups left: ${MAX_ROUNDS - live.round}.`);
  }
  if (outcomes.length) {
    lines.push("", "## Recorded outcomes");
    for (const o of outcomes) lines.push(outcomeLine(o));
  }
  lines.push("", "---", COUNSEL_NOTICE);

  const rounds = Array.from({ length: current }, (_, i) => i + 1).map((r) => {
    const s = synthesisOf(r);
    const f = followUpOf(r);
    return {
      round: r,
      follow_up: f ? { ...f.followUp, council: f.council, pack: f.manifest, created_at: f.createdAt } : null,
      synthesis: s ? { moderator: s.counselorId, content: s.content } : null,
      opinions: roundTurns(r).filter(isOpinion).map((t) => ({ counselor: t.counselorId, model: t.model, kind: t.kind, content: t.content })),
    };
  });

  return {
    content: [text(lines.join("\n"))],
    structuredContent: {
      session_id: sessionId,
      status,
      round: current,
      max_rounds: MAX_ROUNDS,
      title: summary.title,
      mode: summary.mode,
      council: summary.council,
      progress,
      next_call: nextCall,
      synthesis: synthesis ? { moderator: synthesis.counselorId, content: synthesis.content } : null,
      opinions: opinions.map((t) => ({ counselor: t.counselorId, model: t.model, kind: t.kind, content: t.content })),
      waiting_on: status === "running" ? waiting : [],
      pack: summary.manifest,
      rounds,
      outcomes: outcomes.map((o) => ({
        created_at: o.createdAt,
        recorded_by: o.recordedBy,
        followed: o.followed,
        verdict: o.verdict,
        decision: o.decision,
        outcome: o.outcome,
        credit: o.credit,
      })),
    },
  };
}
