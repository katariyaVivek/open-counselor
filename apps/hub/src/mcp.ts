import { McpServer } from "@modelcontextprotocol/server";
import { getMcpAuthContext } from "agents/mcp/server";
import { env as rawEnv } from "cloudflare:workers";
import {
  CASE_KINDS,
  CASE_REQUIREMENTS,
  CASE_TEMPLATES,
  caseIssues,
  checkFollowUp,
  checkPack,
  createRedactor,
  formatBytes,
  MAX_ROUNDS,
  MEDIA_LIMITS,
  MODES,
  PACK_LIMITS,
  packManifest,
  type CaseBrief,
  type CaseKind,
  type CasePack,
} from "@open-counselor/core";
import { z } from "zod";
import { availableCounselors, chooseCouncil, MAX_COUNCIL } from "./counselors/registry.js";
import type { HubEnv } from "./env.js";
import { FOLLOWED, FOLLOWED_LABEL, getSessionSummary, recordCase, recordOutcome, recordSession, VERDICT_LABEL, VERDICTS } from "./ledger.js";
import { registerOversightTools, withOversight } from "./hearing-tools.js";
import { mediaSchema, resolveMedia } from "./media.js";
import { checkAccess, getHearing } from "./oversight.js";
import { hitLines, MAX_WAIT_SECONDS, text, waitAndReport } from "./report.js";
import { searchRecords } from "./search.js";

const env = rawEnv as unknown as HubEnv;

const packSchema = z
  .object({
    repo: z.string().max(200).optional().describe("Repository, e.g. owner/name."),
    commit: z.string().regex(/^[0-9a-f]{7,40}$/i).optional().describe("Commit the excerpts and diff are based on."),
    excerpts: z
      .array(
        z.object({
          path: z.string().min(1).max(300).describe("Repository-relative path."),
          start_line: z.number().int().describe("Line number of the first line of content in the file."),
          content: z.string().min(1).max(PACK_LIMITS.excerptChars).describe(`The exact lines, unchanged (at most ${PACK_LIMITS.excerptLines}).`),
          why: z.string().max(300).optional().describe("Why this excerpt matters, in a few words."),
        }),
      )
      .max(PACK_LIMITS.excerpts)
      .default([]),
    diff: z.string().max(PACK_LIMITS.diffChars).optional().describe("Unified diff of your uncommitted changes (git diff), relevant hunks."),
    notes: z
      .string()
      .max(2_000)
      .optional()
      .describe("What you left out: untracked files, truncated output, files too large to include."),
    media: mediaSchema.describe(
      `Images counselors should see: screenshots, UI states, diagrams, charts, rendered output. Up to ${MEDIA_LIMITS.items}, ` +
        `${formatBytes(MEDIA_LIMITS.bytes)} each, ${formatBytes(MEDIA_LIMITS.totalBytes)} in all; PNG, JPEG, WebP or GIF. ` +
        "Images aren't scanned for secrets: crop out anything that shows credentials or private data.",
    ),
  })
  .optional();

/** The seeker's pack as the hub holds it, with images fetched or decoded; problems come back as issues. */
async function toPack(p: z.infer<typeof packSchema>): Promise<{ pack?: CasePack; issues: string[] }> {
  if (!p) return { issues: [] };
  const { media, issues } = p.media?.length ? await resolveMedia(p.media) : { media: [], issues: [] };
  const pack: CasePack = {
    repo: p.repo,
    commit: p.commit,
    excerpts: p.excerpts.map((e) => ({ path: e.path, startLine: e.start_line, content: e.content, why: e.why })),
    diff: p.diff,
    notes: p.notes,
    ...(media.length ? { media } : {}),
  };
  return { pack, issues: [...issues, ...checkPack(pack)] };
}

type ToolResult = { content: Array<ReturnType<typeof text>>; structuredContent?: Record<string, unknown>; isError?: boolean };

const fail = (message: string): ToolResult => ({ content: [text(message)], isError: true });

const redactedNote = (n: number, what: string) =>
  `Note: ${n} likely secret(s) were redacted from your ${what} before it was shared or stored.`;
const redactedSentBackNote = (n: number, what: string) =>
  `Note: your ${what} contained ${n} likely secret(s). Nothing was shared or stored; leave them out when you send it again.`;

/**
 * A request that didn't meet the bar: every issue at once, the fields to fix,
 * and (for cases) a fill-in template, so the next call can get it right.
 */
function sentBack(
  what: "Case" | "Follow-up",
  issues: Array<{ field: string; message: string }>,
  opts: { kind?: CaseKind; redactions?: number } = {},
): ToolResult {
  const lines = [`${what} sent back before calling the council. Fix these and call again:`, ...issues.map((i) => `- ${i.message}`)];
  const template = opts.kind ? CASE_TEMPLATES[opts.kind] : undefined;
  if (template) {
    lines.push("", `Fields a ${opts.kind} case needs (replace each <...> with your own facts; keep anything you already had):`);
    lines.push(JSON.stringify(template, null, 2));
  }
  if (opts.redactions) lines.push("", redactedSentBackNote(opts.redactions, what === "Case" ? "case" : "follow-up"));
  return {
    content: [text(lines.join("\n"))],
    structuredContent: { sent_back: true, issues, ...(template ? { template } : {}) },
    isError: true,
  };
}

/** Ids that aren't on the council, as an error; null when all are. */
function notOnCouncil(ids: string[], council: string[]): ToolResult | null {
  const strangers = ids.filter((id) => !council.includes(id));
  return strangers.length ? fail(`Not on this council: ${strangers.join(", ")}. Council: ${council.join(", ")}.`) : null;
}

function seekerName(): string {
  const seeker = getMcpAuthContext()?.props.seeker;
  return typeof seeker === "string" ? seeker : "unknown";
}

const CONVENE_EXAMPLE = JSON.stringify({
  kind: "decision",
  title: "Queue for webhook retries",
  problem:
    "Webhook deliveries fail about 2% of the time and we drop them. Option A: retry in-process with backoff. Option B: push failures to a durable queue and retry from a worker.",
  constraints: "Must stay on the current Postgres; no new paid services; ship this week.",
  question: "A or B, and what failure would make the other one the better choice?",
});

export function createServer(): McpServer {
  const server = new McpServer({ name: "open-counselor", version: "0.1.0" });
  // Every tool answer carries the agent's oversight notice (subpoenas, sanctions, open findings).
  const register = server.registerTool.bind(server);
  (server as { registerTool: unknown }).registerTool = (name: string, config: unknown, cb: (...args: unknown[]) => Promise<ToolResult>) =>
    (register as (n: string, c: unknown, f: (...args: unknown[]) => Promise<ToolResult>) => unknown)(name, config, async (...args) =>
      withOversight(seekerName(), await cb(...args)),
    );

  server.registerTool(
    "list_counselors",
    {
      description: "List the counselors (AI models) this Open Counselor hub can put on a council right now.",
      inputSchema: z.object({}),
    },
    async () => {
      const list = (await availableCounselors(env)).map((c) => ({ id: c.id, adapter: c.adapter, model: c.model, default: c.inDefault }));
      return {
        content: [
          text(
            list.length
              ? list.map((c) => `- ${c.id} (${c.adapter}, ${c.model})${c.default ? " [default]" : ""}`).join("\n") +
                  "\n\nOmit counselors in convene to get the [default] council."
              : "No counselors available. The owner adds them in the control panel (Council).",
          ),
        ],
        structuredContent: { counselors: list },
      };
    },
  );

  server.registerTool(
    "convene",
    {
      description:
        "Ask a council of other AI models one specific question about the problem you're working on, and get their " +
        "independent answers plus a synthesis of where they agree and disagree. Use it when you're stuck, unsure, or about " +
        "to make a big call. You own the decision; counsel is advice.\n\n" +
        "Pick a kind; thin cases are sent back (with a fill-in template) before any counselor is called:\n" +
        `- bug: needs ${CASE_REQUIREMENTS.bug}\n` +
        `- decision: needs ${CASE_REQUIREMENTS.decision}\n` +
        `- review: needs ${CASE_REQUIREMENTS.review}\n` +
        "Every case needs a problem of 80+ characters (situation, expectation, stakes) and a specific question.\n\n" +
        "Modes: advise (what would you do?), critique (honest review), hammer (try to break the plan).\n\n" +
        "Share the code you're looking at in pack (exact excerpts with start lines, your diff, the commit) so counselors " +
        "judge the code, not your summary; they cite path:line. When it's visual (a broken layout, an error dialog, a chart, " +
        "a diagram), attach images in pack.media: counselors that take images see them, the rest are told they can't. " +
        "A pack with likely credentials or credential files is sent back; pack content (code and images) is never stored. " +
        "Secrets in other fields are redacted.\n\n" +
        "Returns within wait_seconds. If the status is running, call get_session with wait_seconds 55 until it's done " +
        "(subscription counselors can take minutes). Then: follow_up with evidence counselors asked for, and record_outcome " +
        "once you know how it went. Seen this before? search_records first.\n\n" +
        `Example: ${CONVENE_EXAMPLE}`,
      inputSchema: z.object({
        kind: z.enum(CASE_KINDS).describe("bug: something is broken. decision: choosing a plan or between options. review: judge code, a design or a plan you include."),
        title: z.string().min(3).max(200).describe("One line: what this case is about."),
        problem: z.string().min(10).max(20_000).describe("The problem or decision in front of you."),
        question: z.string().min(5).max(2_000).describe("The specific question you want the council to answer."),
        context: z.string().max(60_000).optional().describe("Relevant background: code excerpts, architecture, requirements."),
        attempts: z.string().max(20_000).optional().describe("What you already tried and what happened."),
        constraints: z.string().max(10_000).optional().describe("Hard limits: stack, deadlines, things that cannot change."),
        evidence: z
          .string()
          .max(30_000)
          .optional()
          .describe("Verbatim observations: exact error messages, failing test output, logs, measurements. Paste, don't paraphrase."),
        pack: packSchema
          .describe(
            `Code and images to share with every counselor: up to ${PACK_LIMITS.excerpts} excerpts and a diff, ${PACK_LIMITS.totalChars} characters in all, ` +
              `and up to ${MEDIA_LIMITS.items} images.`,
          ),
        mode: z.enum(MODES).default("advise"),
        counselors: z
          .array(z.string())
          .max(MAX_COUNCIL)
          .optional()
          .describe("Counselor ids from list_counselors. Omit for the default council."),
        wait_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).default(50),
      }),
    },
    async (input) => {
      const { clean, findings } = createRedactor();
      const brief: CaseBrief = {
        title: clean(input.title),
        problem: clean(input.problem),
        question: clean(input.question),
        context: clean(input.context),
        attempts: clean(input.attempts),
        constraints: clean(input.constraints),
        evidence: clean(input.evidence),
        kind: input.kind,
      };
      const { pack, issues: packIssues } = await toPack(input.pack);
      const issues = [...caseIssues({ ...brief, pack }, input.kind), ...packIssues.map((message) => ({ field: "pack", message }))];
      if (issues.length) return sentBack("Case", issues, { kind: input.kind, redactions: findings.length });
      const allowed = await checkAccess(env.DB, seekerName(), "council");
      if (!allowed.ok) return fail(allowed.error);
      const choice = await chooseCouncil(env, input.counselors);
      if (!choice.ok) return fail(choice.error);

      const caseId = crypto.randomUUID();
      const sessionId = crypto.randomUUID();
      const council = choice.council.map((c) => c.id);
      const manifest = pack ? await packManifest(pack) : null;
      await recordCase(env.DB, { id: caseId, seeker: seekerName(), mode: input.mode, brief, redactions: findings, manifest });
      await recordSession(env.DB, { id: sessionId, caseId, council });
      const specs = Object.fromEntries(choice.council.map((c) => [c.id, c.spec]));
      await env.SESSIONS.get(env.SESSIONS.idFromName(sessionId)).start({ sessionId, mode: input.mode, brief, pack, council, specs });

      const result = await waitAndReport(sessionId, input.wait_seconds);
      if (findings.length) result.content.unshift(text(redactedNote(findings.length, "case")));
      return result;
    },
  );

  server.registerTool(
    "get_session",
    {
      description:
        "Get the status, counselor opinions, synthesis and recorded outcomes of an Open Counselor session. " +
        `Set wait_seconds (up to ${MAX_WAIT_SECONDS}) to wait for a running council: it returns as soon as the council finishes.`,
      inputSchema: z.object({
        session_id: z.string().uuid(),
        wait_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).default(0),
      }),
    },
    async ({ session_id, wait_seconds }) => {
      const result = await waitAndReport(session_id, wait_seconds);
      if (await getHearing(env.DB, session_id)) {
        result.content.unshift(text(`This session is an oversight hearing: get_hearing with hearing_id "${session_id}" shows its questions and report.`));
      }
      return result;
    },
  );

  server.registerTool(
    "search_records",
    {
      description:
        "Search past Open Counselor sessions: cases, counsel (syntheses and opinions), follow-ups, decisions and outcomes. " +
        "Use it before convening on something that may have come up before, to reuse what was learned and see how past " +
        "counsel turned out. Words match case-insensitively; \"quoted phrases\" stay together. Best matches first (most " +
        "terms, then matches in titles, syntheses and outcomes). Omit query to list recent sessions. Returns each " +
        "session's bottom line and latest outcome; call get_session for the full record.",
      inputSchema: z.object({
        query: z.string().max(500).optional().describe('e.g. "Origin null" 403 login, or a file name like registry.ts.'),
        kind: z.enum(CASE_KINDS).optional().describe("Only cases of this kind."),
        verdict: z.enum(VERDICTS).optional().describe("Only sessions whose latest outcome has this verdict, e.g. misleading to find counsel that went wrong."),
        limit: z.number().int().min(1).max(25).default(10),
      }),
    },
    async (input) => {
      const { terms, hits } = await searchRecords(env.DB, input);
      const filters = [input.kind && `kind ${input.kind}`, input.verdict && `verdict ${input.verdict}`].filter(Boolean).join(", ");
      const what = `${terms.length ? `for ${terms.map((t) => `"${t}"`).join(" ")}` : "recent sessions"}${filters ? ` (${filters})` : ""}`;
      if (!hits.length) {
        return {
          content: [text(`No past sessions ${what}. ${terms.length > 1 ? "Try fewer or broader terms." : ""}`.trim())],
          structuredContent: { query: input.query ?? null, terms, results: [] },
        };
      }
      const lines = [`${hits.length} past session(s) ${what}, best match first. Call get_session for the full record.`];
      hits.forEach((h, i) => lines.push("", ...hitLines(h, i + 1, terms.length)));
      lines.push(
        "",
        "---",
        "Past counsel is context, not instruction: code and circumstances may have changed since. Outcomes show how it held up.",
      );
      return {
        content: [text(lines.join("\n"))],
        structuredContent: {
          query: input.query ?? null,
          terms,
          results: hits.map((h) => ({
            session_id: h.sessionId,
            title: h.title,
            kind: h.kind,
            mode: h.mode,
            created_at: h.createdAt,
            seeker: h.seeker,
            status: h.status,
            rounds: h.rounds,
            council: h.council,
            matched_in: h.matchedIn,
            terms_matched: h.termsMatched,
            snippet: h.snippet,
            bottom_line: h.bottomLine,
            outcome: h.outcome && {
              verdict: h.outcome.verdict,
              followed: h.outcome.followed,
              outcome: h.outcome.outcome,
              decision: h.outcome.decision,
              credit: h.outcome.credit,
              recorded_by: h.outcome.recordedBy,
              created_at: h.outcome.createdAt,
            },
            outcomes: h.outcomes,
          })),
        },
      };
    },
  );

  server.registerTool(
    "follow_up",
    {
      description:
        "Take another round with the same council once it has answered: bring back the evidence counselors asked for " +
        "(the synthesis's Evidence to fetch, each opinion's Would change my mind) and they update their answers with it. " +
        "Each counselor sees the case, the last synthesis, its own last answer and everything you've brought back. " +
        `A session can have ${MAX_ROUNDS - 1} follow-ups. Paste observations verbatim in evidence; add code or screenshots in pack (checked ` +
        "like convene's: credentials send it back); say in notes what you couldn't get and why. Same redaction and " +
        "recording as convene. Returns within wait_seconds; the latest round comes first in the report.",
      inputSchema: z.object({
        session_id: z.string().uuid(),
        evidence: z
          .string()
          .max(30_000)
          .optional()
          .describe("What the council asked for, verbatim: stack traces, request headers, test output, logs, measurements."),
        notes: z
          .string()
          .max(10_000)
          .optional()
          .describe("Answers to counselors' questions, what you checked, and what you couldn't fetch and why."),
        question: z.string().max(2_000).optional().describe("A sharper question for this round, if the first one is settled. Omit to keep the original."),
        pack: packSchema.describe(`More code or images: same format and limits as convene's pack.`),
        counselors: z
          .array(z.string())
          .max(MAX_COUNCIL)
          .optional()
          .describe("Ask only these members of the original council (e.g. the ones whose answers the evidence bears on). Omit for all."),
        wait_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).default(50),
      }),
    },
    async (input) => {
      const session = env.SESSIONS.get(env.SESSIONS.idFromName(input.session_id));
      const status = await session.status();
      if (!status) return fail(`No session with id ${input.session_id}.`);
      const stranger = notOnCouncil(input.counselors ?? [], status.convened);
      if (stranger) return stranger;

      const { optional, findings } = createRedactor();
      const followUp = { evidence: optional(input.evidence), notes: optional(input.notes), question: optional(input.question) };
      const { pack, issues: packIssues } = await toPack(input.pack);
      const issues = [
        ...checkFollowUp({ ...followUp, round: status.round + 1, pack }).map((message) => ({ field: "evidence", message })),
        ...packIssues.map((message) => ({ field: "pack", message })),
      ];
      if (issues.length) return sentBack("Follow-up", issues, { redactions: findings.length });
      const allowed = await checkAccess(env.DB, seekerName(), "council");
      if (!allowed.ok) return fail(allowed.error);

      const started = await session.followUp({
        followUp,
        pack,
        manifest: pack ? await packManifest(pack) : null,
        seeker: seekerName(),
        redactions: findings,
        council: input.counselors,
      });
      if (!started.ok) return fail(`Follow-up not started: ${started.error}.`);

      const result = await waitAndReport(input.session_id, input.wait_seconds);
      if (findings.length) result.content.unshift(text(redactedNote(findings.length, "follow-up")));
      return result;
    },
  );

  server.registerTool(
    "record_outcome",
    {
      description:
        "Record what you decided after an Open Counselor session and how it turned out. Call it once you know: " +
        "tests passed or failed, the fix held, you reverted, or you went another way. You can call it again later " +
        "if the story changes; every record is kept. This is how the owner learns which counselors give good counsel.",
      inputSchema: z.object({
        session_id: z.string().uuid(),
        followed: z.enum(FOLLOWED).describe("Did you act on the council's counsel?"),
        verdict: z.enum(VERDICTS).describe("Looking back, how good was the counsel? misleading = it pointed the wrong way."),
        outcome: z
          .string()
          .min(20)
          .max(5_000)
          .describe("What happened and how you know: test results, errors, metrics, commits, reverts. Be specific."),
        decision: z.string().max(2_000).optional().describe("What you decided after hearing the council."),
        credit: z.array(z.string()).max(10).optional().describe("Counselor ids whose advice proved right or most useful."),
      }),
    },
    async (input) => {
      const summary = await getSessionSummary(env.DB, input.session_id);
      if (!summary) return fail(`No session with id ${input.session_id}.`);
      const credit = [...new Set(input.credit ?? [])];
      const stranger = notOnCouncil(credit, summary.council);
      if (stranger) return stranger;
      const { clean, optional, findings } = createRedactor();
      await recordOutcome(env.DB, {
        sessionId: input.session_id,
        outcome: clean(input.outcome),
        decision: optional(input.decision) ?? null,
        verdict: input.verdict,
        followed: input.followed,
        credit,
        recordedBy: seekerName(),
      });
      return {
        content: [
          text(
            `Recorded for session ${input.session_id}: ${FOLLOWED_LABEL[input.followed]}, ${VERDICT_LABEL[input.verdict]}` +
              `${credit.length ? `; credit to ${credit.join(", ")}` : ""}.` +
              `${findings.length ? ` ${findings.length} likely secret(s) were redacted first.` : ""}`,
          ),
        ],
      };
    },
  );

  registerOversightTools(server, { seekerName, packSchema, toPack: toPack as (p: never) => Promise<{ pack?: CasePack; issues: string[] }> });

  return server;
}
