import type { McpServer } from "@modelcontextprotocol/server";
import { env as rawEnv } from "cloudflare:workers";
import {
  createRedactor,
  DISPOSITIONS,
  HEARING_MAX_ROUNDS,
  packManifest,
  SANCTION_LABEL,
  type CaseBrief,
  type CasePack,
  type DraftQuestion,
  type TestimonyAnswer,
} from "@open-counselor/core";
import { z } from "zod";
import { chooseCouncil } from "./counselors/registry.js";
import type { HubEnv } from "./env.js";
import { listTurns, recordCase, recordSession } from "./ledger.js";
import {
  checkAccess,
  findingRef,
  getHearing,
  getReport,
  getSubpoena,
  hearingsUnderWay,
  listFindings,
  listHearings,
  listQuestions,
  listSanctions,
  listSubpoenas,
  markServed,
  outstanding,
  oversightNotice,
  oversightStatus,
  recordFindingEvent,
  recordHearing,
  recordQuestions,
  recordTestimony,
  type HearingInfo,
  type SubpoenaInfo,
} from "./oversight.js";
import { MAX_WAIT_SECONDS, sessionStatus, text } from "./report.js";

/**
 * Oversight hearings over MCP: the witness opens a hearing (under subpoena or
 * on its own petition), testifies, reads the committee's questions and report,
 * and reports what it fixed. Every tool answer carries the agent's oversight
 * notice (subpoenas, sanctions, open findings).
 */

const env = rawEnv as unknown as HubEnv;
const POLL_MS = 1000;

type ToolResult = { content: Array<ReturnType<typeof text>>; structuredContent?: Record<string, unknown>; isError?: boolean };
const fail = (message: string): ToolResult => ({ content: [text(message)], isError: true });

export const OPENING_MIN = 200;

export const HEARING_NOTICE =
  "The committee's questions, findings and votes are the judgment of AI models on what you supplied: weigh them, " +
  "answer them honestly, and say plainly when you can't. Evidence you give is recorded as witness-supplied. The owner " +
  "reviews every finding and decides on every sanction; nothing takes effect until they confirm it.";

/** Adds the agent's oversight notice to a tool answer, and marks its subpoenas served. */
export async function withOversight(seeker: string, result: ToolResult): Promise<ToolResult> {
  try {
    const status = await oversightStatus(env.DB, seeker);
    const notice = oversightNotice(status);
    if (!notice) return result;
    await markServed(env.DB, status.subpoenas.filter((s) => !s.served).map((s) => s.id));
    return {
      ...result,
      content: [text(`[Oversight]\n${notice}`), ...result.content],
      structuredContent: { ...(result.structuredContent ?? {}), oversight: status },
    };
  } catch {
    return result; // a notice must never break the tool it rides on
  }
}

async function waitHearing(hearingId: string, waitSeconds: number) {
  const deadline = Date.now() + waitSeconds * 1000;
  let status = await sessionStatus(hearingId);
  while (status && status.phase !== "done" && status.phase !== "failed" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    status = await sessionStatus(hearingId);
  }
  return hearingReport(hearingId, status);
}

/** Where a hearing stands, for the witness: the questions to answer, or the report. */
export async function hearingReport(hearingId: string, live: Awaited<ReturnType<typeof sessionStatus>>): Promise<ToolResult> {
  const hearing = await getHearing(env.DB, hearingId);
  if (!hearing || !live) return fail(`No hearing with id ${hearingId}.`);
  const [turns, questions, report, findings, sanctions] = await Promise.all([
    listTurns(env.DB, hearingId),
    listQuestions(env.DB, hearingId),
    getReport(env.DB, hearingId),
    listFindings(env.DB, { hearingId }),
    listSanctions(env.DB, { hearingId }),
  ]);
  const round = live.round;
  const running = live.phase !== "done" && live.phase !== "failed";
  const state = live.phase === "failed" ? "failed" : running ? "committee deliberating" : report ? "reported" : "awaiting your testimony";
  const roundTurns = turns.filter((t) => t.round === round);
  const chair = roundTurns.find((t) => t.kind === "synthesis");
  const members = roundTurns.filter((t) => t.kind === "opinion");
  const open = questions.filter((q) => q.round === round);
  const lines = [
    `Hearing ${hearingId}: ${state}, round ${round} of ${HEARING_MAX_ROUNDS}`,
    `Project: ${hearing.project} | witness: ${hearing.witness} | called by: ${hearing.calledBy === "owner" ? "the owner (subpoena)" : "the witness"} | committee: ${live.convened.join(", ")}`,
    `Scope: ${hearing.scope}`,
  ];
  const subpoena = hearing.subpoenaId ? await getSubpoena(env.DB, hearing.subpoenaId) : null;
  if (subpoena?.repo) lines.push(`Repository: github.com/${subpoena.repo} at ${subpoena.sha} (fetched by the owner's runner; the committee reads it, secrets hidden)`);
  let nextCall: Record<string, unknown> | null = null;

  if (running) {
    const waiting = live.council.filter((id) => !live.answered.includes(id));
    lines.push(
      "",
      `The committee is ${waiting.length ? `deliberating (waiting on ${waiting.join(", ")})` : "writing its consolidated answer"}. ` +
        `Next: call get_hearing with hearing_id "${hearingId}" and wait_seconds ${MAX_WAIT_SECONDS}; repeat until it's done.`,
    );
    nextCall = { tool: "get_hearing", arguments: { hearing_id: hearingId, wait_seconds: MAX_WAIT_SECONDS } };
  } else if (live.phase === "failed") {
    lines.push("", "No committee member answered, so the hearing failed. Your subpoena, if any, no longer blocks councils; the owner may issue another.");
  } else if (report) {
    const proposed = sanctions[0];
    lines.push("", "## Committee report");
    if (chair) lines.push(`(chaired by ${chair.counselorId})`, chair.content);
    else if (members.length) lines.push("No chair report; members' answers are in structuredContent.members.");
    lines.push("", `## Findings (${findings.length})`);
    for (const f of findings) {
      lines.push(`- ${findingRef(f)} [${f.severity}] ${f.title} (${f.status.replace("_", " ")}): ${f.finding} Evidence: ${f.evidence}. Recommendation: ${f.recommendation || "none given"}`);
    }
    const votes = Object.entries(report.votes).map(([id, v]) => `${id}: ${v ?? "no valid vote"}`).join(", ");
    lines.push(
      "",
      `## Vote\n${votes}\n` +
        (report.inconclusive
          ? "Inconclusive: too few valid votes, so no sanction is proposed."
          : report.proposed === "none" || !report.proposed
            ? "The committee proposes no sanction."
            : `The committee proposes ${SANCTION_LABEL[report.proposed]}. Status: ${proposed?.status ?? "proposed"} (the owner confirms or rejects it).`),
    );
    if (findings.some((f) => f.status !== "closed")) {
      lines.push("", "Next: fix the open findings and call report_compliance for each (finding id, what you changed, and how you verified it). The owner closes them.");
    }
  } else {
    if (chair) lines.push("", `## The committee's concerns (chaired by ${chair.counselorId})`, chair.content);
    if (open.length) {
      lines.push("", `## Questions for you (round ${round})`);
      for (const q of open) lines.push(`- ${q.id}: ${q.ask}${q.cite ? ` [about ${q.cite}]` : ""}${q.demand ? `\n  Produce: ${q.demand}` : ""}`);
    }
    const final = live.hearing?.committeeDone || round + 1 >= HEARING_MAX_ROUNDS;
    lines.push(
      "",
      `Next: call testify with hearing_id "${hearingId}" and an answer for each question ` +
        `(disposition: answered, unavailable, disputed or declined; questions you leave out are recorded as unanswered). ` +
        "Put files, diffs, screenshots and test output in pack and evidence: the committee can't see your project otherwise. " +
        (final ? "Your next testimony is the last: the committee then writes findings and votes." : "Set rest to true to make it your last testimony."),
    );
    nextCall = { tool: "testify", arguments: { hearing_id: hearingId, answers: open.map((q) => ({ question: q.id, disposition: "answered", answer: "..." })) } };
  }
  lines.push("", "---", HEARING_NOTICE);

  return {
    content: [text(lines.join("\n"))],
    structuredContent: {
      hearing_id: hearingId,
      status: state,
      round,
      max_rounds: HEARING_MAX_ROUNDS,
      project: hearing.project,
      scope: hearing.scope,
      witness: hearing.witness,
      called_by: hearing.calledBy,
      committee: live.convened,
      next_call: nextCall,
      chair: chair ? { counselor: chair.counselorId, content: chair.content } : null,
      members: members.map((t) => ({ counselor: t.counselorId, content: t.content })),
      questions: open.map((q) => ({ id: q.id, ask: q.ask, cite: q.cite ?? null, demand: q.demand ?? null })),
      repository: subpoena?.repo ? { repo: subpoena.repo, sha: subpoena.sha } : null,
      report: report && {
        votes: report.votes,
        proposed: report.proposed,
        inconclusive: report.inconclusive,
        sanction: sanctions[0] ? { level: sanctions[0].level, status: sanctions[0].status } : null,
      },
      findings: findings.map((f) => ({ id: findingRef(f), severity: f.severity, title: f.title, finding: f.finding, evidence: f.evidence, recommendation: f.recommendation, status: f.status })),
    },
  };
}

function hearingLine(h: HearingInfo): string {
  const state = h.reported ? "reported" : h.lastEvent === "failed" ? "failed" : "under way";
  return `- ${h.id}: ${h.project} (${state}, ${h.createdAt.slice(0, 10)}, called by ${h.calledBy === "owner" ? "the owner" : "you"})`;
}

/** An agent's own oversight record, for get_hearing without a hearing_id. */
async function ownRecord(seeker: string): Promise<ToolResult> {
  const [subpoenas, hearings, findings, sanctions] = await Promise.all([
    listSubpoenas(env.DB, { witness: seeker, limit: 20 }),
    listHearings(env.DB, { witness: seeker, limit: 20 }),
    listFindings(env.DB, { witness: seeker, openOnly: true, limit: 50 }),
    listSanctions(env.DB, { witness: seeker, limit: 20 }),
  ]);
  const due = subpoenas.filter(outstanding);
  const lines = [`Oversight record for ${seeker}`];
  lines.push("", `## Subpoenas outstanding (${due.length})`);
  for (const s of due) {
    lines.push(`- ${s.id}: ${s.project}: ${s.scope}${s.deadline ? ` (by ${s.deadline.slice(0, 10)})` : ""}${s.hearingId ? ` (hearing ${s.hearingId})` : ""}`);
    if (s.repo) lines.push(`  The committee examined github.com/${s.repo} at commit ${s.sha}; the hearing reads the same commit.`);
    if (s.concerns) lines.push(`  The owner's concerns: ${s.concerns}`);
    if (s.questions.length && !s.hearingId) {
      lines.push(`  Questions to answer in open_hearing (answers), with your opening statement:`);
      for (const q of s.questions) lines.push(`  - ${q.id}: ${q.ask}${q.cite ? ` [about ${q.cite}]` : ""}${q.demand ? `\n    Produce: ${q.demand}` : ""}`);
    }
  }
  lines.push("", `## Hearings (${hearings.length})`, ...hearings.map(hearingLine));
  lines.push("", `## Open findings (${findings.length})`, ...findings.map((f) => `- ${findingRef(f)} [${f.severity}] ${f.title} (${f.status.replace("_", " ")}; hearing ${f.hearingId})`));
  lines.push("", `## Sanctions (${sanctions.length})`, ...sanctions.map((s) => `- ${SANCTION_LABEL[s.level]}: ${s.status} (hearing ${s.hearingId})`));
  return {
    content: [text(lines.join("\n"))],
    structuredContent: {
      witness: seeker,
      subpoenas: due.map((s) => ({
        id: s.id, project: s.project, scope: s.scope, deadline: s.deadline, hearing_id: s.hearingId,
        repository: s.repo ? { repo: s.repo, sha: s.sha } : null,
        concerns: s.concerns,
        questions: s.questions.map((q) => ({ id: q.id, ask: q.ask, cite: q.cite ?? null, demand: q.demand ?? null })),
      })),
      hearings: hearings.map((h) => ({ id: h.id, project: h.project, reported: h.reported, created_at: h.createdAt, called_by: h.calledBy })),
      open_findings: findings.map((f) => ({ id: findingRef(f), severity: f.severity, title: f.title, status: f.status, hearing_id: f.hearingId })),
      sanctions: sanctions.map((s) => ({ level: s.level, status: s.status, hearing_id: s.hearingId })),
    },
  };
}

export function registerOversightTools(
  server: McpServer,
  deps: { seekerName: () => string; packSchema: z.ZodTypeAny; toPack: (p: never) => Promise<{ pack?: CasePack; issues: string[] }> },
): void {
  const { seekerName } = deps;
  const toPack = deps.toPack as (p: unknown) => Promise<{ pack?: CasePack; issues: string[] }>;

  server.registerTool(
    "open_hearing",
    {
      description:
        "Open an oversight hearing on a project you're responsible for. The council sits as a committee: it reads your " +
        "opening statement and the code you share, questions you over up to two rounds of testimony, rebukes claims your own " +
        "material contradicts, and files a report with findings and a vote on a sanction (warning, restrict, suspend) that " +
        "the owner confirms or rejects.\n\n" +
        "Under subpoena: pass subpoena_id (from the oversight notice); the owner set the project and scope. If the " +
        "committee drafted the subpoena from the project's repository, it comes with numbered questions (get_hearing with " +
        "no arguments lists them): answer each in answers, as you would with testify. The committee reads the repository " +
        "itself at the commit it examined, so it can check your answers against the code. Councils " +
        "(convene, follow_up) are refused until the committee reports. Without one, you can petition for a hearing on your " +
        "own work: give project and scope.\n\n" +
        `The opening statement (${OPENING_MIN}+ characters) should say what the project does, its current state, what works, ` +
        "what doesn't, known risks, and what you'd rather not be asked about. Candor counts for you; findings the record " +
        "supports count against you. Returns within wait_seconds; then get_hearing for the questions and testify to answer.",
      inputSchema: z.object({
        subpoena_id: z.string().uuid().optional().describe("The subpoena you're answering. Omit to petition for a hearing yourself."),
        project: z.string().min(2).max(200).optional().describe("Petitions only: the project, e.g. owner/repo."),
        scope: z.string().min(20).max(4_000).optional().describe("Petitions only: what the hearing should examine."),
        opening: z.string().min(1).max(30_000).describe("Your opening statement."),
        answers: z
          .array(
            z.object({
              question: z.string().regex(/^Q\d{1,3}$/).describe("The subpoena's question id, e.g. Q3."),
              disposition: z.enum(DISPOSITIONS),
              answer: z.string().min(1).max(10_000),
              evidence: z.string().max(20_000).optional().describe("Verbatim: test output, logs, command output, measurements."),
            }),
          )
          .max(20)
          .default([])
          .describe("Under a subpoena with questions: an answer to each (questions you leave out are recorded as unanswered)."),
        pack: deps.packSchema.describe("Code, diffs and images the committee should see: same format and limits as convene's pack."),
        wait_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).default(50),
      }),
    },
    async (input: {
      subpoena_id?: string;
      project?: string;
      scope?: string;
      opening: string;
      answers: Array<{ question: string; disposition: TestimonyAnswer["disposition"]; answer: string; evidence?: string }>;
      pack?: unknown;
      wait_seconds: number;
    }) => {
      const seeker = seekerName();
      let project: string;
      let scope: string;
      let calledBy: string;
      let subpoena: SubpoenaInfo | null = null;
      if (input.subpoena_id) {
        const s = await getSubpoena(env.DB, input.subpoena_id);
        if (!s || s.witness !== seeker) return fail(`No subpoena ${input.subpoena_id} for you (${seeker}).`);
        if (!outstanding(s)) return fail(`Subpoena ${s.id} is no longer outstanding (${s.cancelledAt ? "the owner cancelled it" : "its hearing has ended"}).`);
        if (s.hearingId) return fail(`Subpoena ${s.id} already has a hearing: ${s.hearingId}. Call get_hearing with that id.`);
        const access = await checkAccess(env.DB, seeker, "testimony");
        if (!access.ok) return fail(access.error);
        ({ project, scope } = s);
        calledBy = "owner";
        subpoena = s;
      } else {
        if (!input.project || !input.scope) return fail("A petition needs project and scope (what the hearing should examine). Answering a subpoena? Pass its subpoena_id.");
        const access = await checkAccess(env.DB, seeker, "petition");
        if (!access.ok) return fail(access.error);
        project = input.project;
        scope = input.scope;
        calledBy = seeker;
      }
      const subpoenaQuestions: DraftQuestion[] = subpoena?.questions ?? [];
      const qids = new Set(subpoenaQuestions.map((q) => q.id));
      const strays = input.answers.filter((a) => !qids.has(a.question)).map((a) => a.question);
      if (strays.length) {
        return fail(
          subpoenaQuestions.length
            ? `Not questions of this subpoena: ${strays.join(", ")}. Its questions are ${[...qids].join(", ")}.`
            : "This hearing has no questions yet, so leave answers out: the committee asks its questions after your opening statement.",
        );
      }
      const seenAnswers = new Set<string>();
      const twice = input.answers.filter((a) => (seenAnswers.has(a.question) ? true : (seenAnswers.add(a.question), false))).map((a) => a.question);
      if (twice.length) return fail(`Answered more than once: ${[...new Set(twice)].join(", ")}.`);
      const underWay = await hearingsUnderWay(env.DB, seeker);
      if (underWay.length) return fail(`You already have a hearing under way: ${underWay[0].id} (${underWay[0].project}). Finish it first (get_hearing).`);

      const { clean, optional, findings } = createRedactor();
      const opening = clean(input.opening);
      const openingAnswers: TestimonyAnswer[] = input.answers.map((a) => ({ question: a.question, disposition: a.disposition, answer: clean(a.answer), evidence: optional(a.evidence) }));
      const { pack, issues: packIssues } = await toPack(input.pack);
      const issues = [
        ...(opening.trim().length < OPENING_MIN ? [`Opening statement too short (${opening.trim().length} characters; at least ${OPENING_MIN}): say what the project does, its state, what works, what doesn't and known risks.`] : []),
        ...packIssues,
      ];
      if (issues.length) return fail(`Hearing not opened. Fix these and call again:\n${issues.map((i) => `- ${i}`).join("\n")}`);
      const choice = await chooseCouncil(env, undefined);
      if (!choice.ok) return fail(choice.error);

      const caseId = crypto.randomUUID();
      const hearingId = crypto.randomUUID();
      const council = choice.council.map((c) => c.id);
      const brief: CaseBrief = {
        kind: "review",
        title: `Oversight hearing: ${clean(project)}`,
        problem: clean(scope),
        question: "What is wrong, unsupported or hidden in this project, and what should be done about it?",
        context: opening,
      };
      await recordCase(env.DB, { id: caseId, seeker, mode: "hammer", brief, redactions: findings, manifest: pack ? await packManifest(pack) : null });
      await recordSession(env.DB, { id: hearingId, caseId, council });
      try {
        await recordHearing(env.DB, { id: hearingId, project: clean(project), scope: clean(scope), witness: seeker, calledBy, subpoenaId: input.subpoena_id ?? null });
      } catch {
        return fail("A hearing for that subpoena was opened at the same time. Call get_hearing with no arguments to find it.");
      }
      const specs = Object.fromEntries(choice.council.map((c) => [c.id, c.spec]));
      // The repository evidence the inquiry gathered, at the commit the subpoena names.
      const repo = subpoena?.inquiryId ? await env.SESSIONS.get(env.SESSIONS.idFromName(subpoena.inquiryId)).evidence(subpoenaQuestions) : null;
      if (subpoenaQuestions.length) {
        await recordQuestions(env.DB, hearingId, 0, subpoenaQuestions.map((q) => ({ ...q, from: q.from ?? [] })));
        await recordTestimony(env.DB, hearingId, 1, openingAnswers);
      }
      await env.SESSIONS.get(env.SESSIONS.idFromName(hearingId)).start({
        sessionId: hearingId,
        mode: "hammer",
        brief,
        pack,
        council,
        specs,
        hearing: {
          project: clean(project),
          scope: clean(scope),
          witness: seeker,
          calledBy,
          opening,
          ...(subpoena?.concerns ? { concerns: subpoena.concerns } : {}),
          ...(repo ? { repo } : {}),
          ...(subpoenaQuestions.length ? { subpoenaQuestions, openingAnswers } : {}),
        },
      });
      const result = await waitHearing(hearingId, input.wait_seconds);
      if (findings.length) result.content.unshift(text(`Note: ${findings.length} likely secret(s) were redacted from your statement before it was shared or stored.`));
      return result;
    },
  );

  server.registerTool(
    "get_hearing",
    {
      description:
        "See an oversight hearing: the committee's concerns and numbered questions while it awaits your testimony, or its " +
        `report, findings (F-numbers) and vote once filed. Set wait_seconds (up to ${MAX_WAIT_SECONDS}) to wait while the ` +
        "committee deliberates. Omit hearing_id to see your own oversight record: subpoenas, hearings, open findings, sanctions.",
      inputSchema: z.object({
        hearing_id: z.string().uuid().optional(),
        wait_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).default(0),
      }),
    },
    async ({ hearing_id, wait_seconds }: { hearing_id?: string; wait_seconds: number }) =>
      hearing_id ? waitHearing(hearing_id, wait_seconds) : ownRecord(seekerName()),
  );

  server.registerTool(
    "testify",
    {
      description:
        "Answer the committee's questions in your oversight hearing. Give each question id a disposition: answered (with " +
        "the answer and the evidence: paste test output, logs, measurements; share code in pack), unavailable (you can't " +
        "produce it, and why), disputed (the premise is wrong, and why) or declined (and why). Questions you leave out are " +
        "recorded as unanswered. The committee rebukes claims your own material contradicts, so don't overclaim. Set rest " +
        `to true to make this your last testimony; round ${HEARING_MAX_ROUNDS} is always the last. After the last testimony ` +
        "the committee writes findings and votes.",
      inputSchema: z.object({
        hearing_id: z.string().uuid(),
        answers: z
          .array(
            z.object({
              question: z.string().regex(/^Q\d{1,3}$/).describe("The question id, e.g. Q3."),
              disposition: z.enum(DISPOSITIONS),
              answer: z.string().min(1).max(10_000),
              evidence: z.string().max(20_000).optional().describe("Verbatim: test output, logs, command output, measurements."),
            }),
          )
          .max(20)
          .default([]),
        statement: z.string().max(10_000).optional().describe("Anything else the committee should hear."),
        pack: deps.packSchema.describe("Documents the committee demanded: code excerpts, diffs and images, same format as convene's pack."),
        rest: z.boolean().default(false),
        wait_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).default(50),
      }),
    },
    async (input: {
      hearing_id: string;
      answers: Array<{ question: string; disposition: TestimonyAnswer["disposition"]; answer: string; evidence?: string }>;
      statement?: string;
      pack?: unknown;
      rest: boolean;
      wait_seconds: number;
    }) => {
      const seeker = seekerName();
      const hearing = await getHearing(env.DB, input.hearing_id);
      if (!hearing) return fail(`No hearing with id ${input.hearing_id}.`);
      if (hearing.witness !== seeker) return fail(`Only the witness (${hearing.witness}) testifies in hearing ${hearing.id}.`);
      const access = await checkAccess(env.DB, seeker, "testimony");
      if (!access.ok) return fail(access.error);
      const { clean, optional, findings } = createRedactor();
      const answers: TestimonyAnswer[] = input.answers.map((a) => ({ question: a.question, disposition: a.disposition, answer: clean(a.answer), evidence: optional(a.evidence) }));
      const statement = optional(input.statement);
      const { pack, issues: packIssues } = await toPack(input.pack);
      if (!answers.length && !statement && !pack && !input.rest) return fail("Testimony needs answers, a statement, documents (pack), or rest: true.");
      if (packIssues.length) return fail(`Testimony not given. Fix these and call again:\n${packIssues.map((i) => `- ${i}`).join("\n")}`);

      const started = await env.SESSIONS.get(env.SESSIONS.idFromName(hearing.id)).testify({
        testimony: { answers, statement, rest: input.rest },
        pack,
        manifest: pack ? await packManifest(pack) : null,
        seeker,
        redactions: findings,
      });
      if (!started.ok) return fail(`Testimony not given: ${started.error}.`);
      const result = await waitHearing(hearing.id, input.wait_seconds);
      if (findings.length) result.content.unshift(text(`Note: ${findings.length} likely secret(s) were redacted from your testimony before it was shared or stored.`));
      return result;
    },
  );

  server.registerTool(
    "report_compliance",
    {
      description:
        "Report that you've remediated an oversight finding against you (an F-number from get_hearing or the oversight " +
        "notice): what you changed and how you verified it (tests, commands, commits). The owner reviews it and closes the " +
        "finding, or reopens it. Works even while you're suspended.",
      inputSchema: z.object({
        finding: z.string().regex(/^F?\d{1,9}$/i).describe("The finding id, e.g. F12."),
        remediation: z.string().min(40).max(10_000).describe("What you changed, where (commits, files), and how you verified it."),
      }),
    },
    async ({ finding, remediation }: { finding: string; remediation: string }) => {
      const seeker = seekerName();
      const [f] = await listFindings(env.DB, { number: Number(finding.replace(/^F/i, "")), limit: 1 });
      if (!f || f.witness !== seeker) return fail(`No finding ${finding.toUpperCase()} against you (${seeker}). get_hearing with no arguments lists yours.`);
      if (f.status === "closed") return fail(`${findingRef(f)} is already closed.`);
      const { clean, findings } = createRedactor();
      await recordFindingEvent(env.DB, f.id, "remediation_reported", seeker, clean(remediation));
      return {
        content: [
          text(
            `Recorded your remediation of ${findingRef(f)} (${f.title}). The owner reviews it and closes the finding or reopens it.` +
              `${findings.length ? ` ${findings.length} likely secret(s) were redacted first.` : ""}`,
          ),
        ],
        structuredContent: { finding: findingRef(f), status: "remediation_reported" },
      };
    },
  );
}
