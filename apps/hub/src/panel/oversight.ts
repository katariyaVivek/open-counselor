import { SANCTION_LABEL, type Severity, type TurnRecord } from "@open-counselor/core";
import type { HubEnv } from "../env.js";
import { getSessionSummary, listTurns } from "../ledger.js";
import { AGENT_NAME, listSeekerTokens } from "../limits.js";
import {
  cancelSubpoena,
  createSubpoena,
  decideSanction,
  findingRef,
  getHearing,
  getReport,
  listFindings,
  listHearings,
  listQuestions,
  listSanctions,
  listSubpoenas,
  listTestimony,
  outstanding,
  overdue,
  recordFindingEvent,
  type FindingInfo,
  type HearingInfo,
  type SanctionInfo,
  type SubpoenaInfo,
} from "../oversight.js";
import { back, flash, str } from "./forms.js";
import { html, markdown, page, timeAgo, type Raw } from "./html.js";

/**
 * Oversight in the panel: the owner subpoenas agents, reads hearings, decides
 * on proposed sanctions (nothing is enforced until confirmed), lifts them, and
 * closes or reopens findings.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOME = "/panel/oversight";

export async function handleOversight(request: Request, env: HubEnv, url: URL, path: string): Promise<Response | null> {
  const post = request.method === "POST";
  if (path === HOME) return post ? null : oversightPage(env, url);
  if (post && path === `${HOME}/subpoena`) return issueSubpoena(env, await request.formData());
  if (post && path === `${HOME}/subpoena/cancel`) return cancel(env, await request.formData());
  if (post && path === `${HOME}/sanction`) return sanction(env, await request.formData());
  if (post && path === `${HOME}/finding`) return finding(env, await request.formData());
  const m = /^\/panel\/h\/([^/]+)$/.exec(path);
  if (m && UUID.test(m[1]) && !post) return hearingPage(env, m[1], url);
  return null;
}

// ---------- actions ----------

async function issueSubpoena(env: HubEnv, form: FormData): Promise<Response> {
  const witness = str(form, "witness", 40);
  const project = str(form, "project", 200);
  const scope = str(form, "scope", 4_000);
  const deadline = str(form, "deadline", 10);
  if (!AGENT_NAME.test(witness)) return back(HOME, { err: "Name the agent to subpoena (letters, digits, dot, dash or underscore)." });
  if (project.length < 2) return back(HOME, { err: "Name the project the hearing examines." });
  if (scope.length < 20) return back(HOME, { err: "Say what the hearing should examine (at least a sentence)." });
  if (deadline && !/^\d{4}-\d{2}-\d{2}$/.test(deadline)) return back(HOME, { err: "Pick a valid deadline date, or leave it empty." });
  await createSubpoena(env.DB, { witness, project, scope, deadline: deadline ? `${deadline}T23:59:59.000Z` : null });
  return back(HOME, { ok: `Subpoena issued to ${witness}. They see it on their next call and can't convene until the committee reports.` });
}

async function cancel(env: HubEnv, form: FormData): Promise<Response> {
  const id = str(form, "id", 40);
  const done = UUID.test(id) && (await cancelSubpoena(env.DB, id));
  return back(HOME, done ? { ok: "Subpoena cancelled; the agent can convene again." } : { err: "That subpoena was already cancelled." });
}

async function sanction(env: HubEnv, form: FormData): Promise<Response> {
  const id = str(form, "id", 40);
  const decision = str(form, "decision", 10);
  const note = str(form, "note", 1_000) || undefined;
  const to = str(form, "back", 100).startsWith("/panel/") ? str(form, "back", 100) : HOME;
  const event = ({ confirm: "confirmed", reject: "rejected", lift: "lifted" } as const)[decision as "confirm" | "reject" | "lift"];
  if (!UUID.test(id) || !event) return back(to, { err: "Unknown sanction decision." });
  const ok = await decideSanction(env.DB, id, event, note);
  if (!ok) return back(to, { err: "That sanction isn't in a state for this decision (someone may have decided it already)." });
  const said = { confirmed: "Sanction confirmed: it's in force now.", rejected: "Sanction rejected; nothing is enforced.", lifted: "Sanction lifted." }[event];
  return back(to, { ok: said });
}

async function finding(env: HubEnv, form: FormData): Promise<Response> {
  const number = Number(str(form, "number", 12));
  const decision = str(form, "decision", 10);
  const note = str(form, "note", 2_000) || undefined;
  const to = str(form, "back", 100).startsWith("/panel/") ? str(form, "back", 100) : HOME;
  const [f] = Number.isInteger(number) && number > 0 ? await listFindings(env.DB, { number, limit: 1 }) : [];
  if (!f || (decision !== "close" && decision !== "reopen")) return back(to, { err: "Unknown finding." });
  if (decision === "close" && f.status === "closed") return back(to, { err: `${findingRef(f)} is already closed.` });
  if (decision === "reopen" && f.status === "open") return back(to, { err: `${findingRef(f)} is already open.` });
  await recordFindingEvent(env.DB, f.id, decision === "close" ? "closed" : "reopened", "owner", note);
  return back(to, { ok: `${findingRef(f)} ${decision === "close" ? "closed" : "reopened"}.` });
}

// ---------- pieces ----------

const SEVERITY_TONE: Record<Severity, string> = { critical: "bad", major: "bad", minor: "warn", info: "mode" };
const severityPill = (s: Severity) => html`<span class="pill ${SEVERITY_TONE[s]}">${s}</span>`;

function sanctionPill(s: SanctionInfo): Raw {
  const tone = s.status === "confirmed" ? "bad" : s.status === "proposed" ? "warn" : "mode";
  return html`<span class="pill ${tone}">${s.level} · ${s.status}</span>`;
}

function hearingState(h: HearingInfo): string {
  if (h.reported) return "reported";
  return h.lastEvent === "failed" ? "failed" : "under way";
}

function sanctionCard(s: SanctionInfo, backTo: string): Raw {
  const decide = (decision: string, label: string, cls: string) =>
    html`<form method="post" action="${HOME}/sanction"><input type="hidden" name="id" value="${s.id}"><input type="hidden" name="back" value="${backTo}"><input type="hidden" name="decision" value="${decision}"><button class="small ${cls}">${label}</button></form>`;
  return html`<div class="card">
    <div class="meta">${sanctionPill(s)}<span>${s.witness}</span><span>${timeAgo(s.createdAt)}</span><a href="/panel/h/${s.hearingId}">hearing</a></div>
    <p><b>${SANCTION_LABEL[s.level]}</b>. ${s.reason}</p>
    ${s.status === "proposed"
      ? html`<div class="controls">${decide("confirm", "Confirm and enforce", "")}${decide("reject", "Reject", "ghost")}</div>
          <div class="small muted">Nothing is enforced until you confirm. Restrict caps the agent at 5 council rounds a day (or its usual limit, if lower); suspend refuses councils but still lets it testify and report compliance.</div>`
      : s.status === "confirmed"
        ? html`<div class="controls">${decide("lift", "Lift", "danger")}</div>`
        : html`<div class="small muted">Decided ${s.decidedAt ? timeAgo(s.decidedAt) : ""}.</div>`}
  </div>`;
}

function findingCard(f: FindingInfo, backTo: string, showHearing = true): Raw {
  const act = (decision: "close" | "reopen", label: string, cls: string) =>
    html`<form method="post" action="${HOME}/finding"><input type="hidden" name="number" value="${f.number}"><input type="hidden" name="back" value="${backTo}"><input type="hidden" name="decision" value="${decision}"><button class="small ${cls}">${label}</button></form>`;
  const remediation = [...f.events].reverse().find((e) => e.event === "remediation_reported");
  return html`<div class="card">
    <div class="meta"><b>${findingRef(f)}</b>${severityPill(f.severity)}<span class="pill ${f.status === "closed" ? "ok" : f.status === "open" ? "mode" : "accent"}">${f.status.replace("_", " ")}</span><span>${f.witness}</span>${showHearing ? html`<a href="/panel/h/${f.hearingId}">hearing</a>` : ""}</div>
    <div class="row-title">${f.title}</div>
    <div class="body">${markdown(f.finding)}</div>
    <div class="small"><b>Evidence:</b> ${f.evidence}</div>
    ${f.recommendation ? html`<div class="small"><b>Recommendation:</b> ${f.recommendation}</div>` : ""}
    ${remediation ? html`<div class="notice small"><b>${remediation.actor} reported remediation ${timeAgo(remediation.createdAt)}:</b> ${remediation.note ?? ""}</div>` : ""}
    <div class="controls">${f.status === "closed" ? act("reopen", "Reopen", "ghost") : act("close", "Close", "ghost")}</div>
  </div>`;
}

function subpoenaRow(s: SubpoenaInfo): Raw {
  return html`<div class="card">
    <div class="meta"><b>${s.witness}</b>${overdue(s) ? html`<span class="pill bad">overdue</span>` : ""}<span>${s.servedAt ? `served ${timeAgo(s.servedAt)}` : "not yet seen by the agent"}</span>${s.deadline ? html`<span>due ${s.deadline.slice(0, 10)}</span>` : ""}${s.hearingId ? html`<a href="/panel/h/${s.hearingId}">hearing under way</a>` : ""}</div>
    <div class="row-title">${s.project}</div>
    <div class="small">${s.scope}</div>
    <div class="controls"><form method="post" action="${HOME}/subpoena/cancel"><input type="hidden" name="id" value="${s.id}"><button class="small danger">Cancel subpoena</button></form></div>
  </div>`;
}

async function agentNames(env: HubEnv): Promise<string[]> {
  const [tokens, seekers] = await Promise.all([
    listSeekerTokens(env.DB),
    env.DB.prepare("SELECT DISTINCT seeker FROM cases ORDER BY seeker LIMIT 200").all<{ seeker: string }>(),
  ]);
  return [...new Set([...tokens.filter((t) => !t.revokedAt).map((t) => t.name), ...seekers.results.map((r) => r.seeker)])].filter((n) => AGENT_NAME.test(n)).sort();
}

// ---------- pages ----------

async function oversightPage(env: HubEnv, url: URL): Promise<Response> {
  const [subpoenas, hearings, sanctions, findings, names] = await Promise.all([
    listSubpoenas(env.DB, { limit: 100 }),
    listHearings(env.DB, { limit: 30 }),
    listSanctions(env.DB, { limit: 100 }),
    listFindings(env.DB, { openOnly: true, limit: 100 }),
    agentNames(env),
  ]);
  const proposed = sanctions.filter((s) => s.status === "proposed");
  const inForce = sanctions.filter((s) => s.status === "confirmed");
  const due = subpoenas.filter(outstanding);
  const running = hearings.some((h) => hearingState(h) === "under way");
  return page(
    "Oversight",
    html`
      <h1>Oversight</h1>
      <p class="muted">Subpoena an agent to testify about a project. The council sits as a committee: it questions the agent over up to two rounds of testimony, then reports findings and votes on a sanction. Sanctions take effect only when you confirm them.</p>
      ${flash(url)}
      <div class="stats">
        <div class="stat"><b>${proposed.length}</b><span>sanctions to decide</span></div>
        <div class="stat"><b>${inForce.length}</b><span>sanctions in force</span></div>
        <div class="stat"><b>${due.length}</b><span>subpoenas outstanding</span></div>
        <div class="stat"><b>${findings.length}</b><span>open findings</span></div>
      </div>

      ${proposed.length ? html`<h2>Sanctions awaiting your decision</h2>${proposed.map((s) => sanctionCard(s, HOME))}` : ""}

      <h2>Issue a subpoena</h2>
      <form class="card stack" method="post" action="${HOME}/subpoena">
        <label>Agent<input type="text" name="witness" list="agents" required placeholder="agent name" pattern="[A-Za-z0-9._\\-]{1,40}"></label>
        <datalist id="agents">${names.map((n) => html`<option value="${n}">`)}</datalist>
        <label>Project<input type="text" name="project" required placeholder="owner/repo, or the project's name"></label>
        <label>What the hearing examines<textarea name="scope" required placeholder="e.g. Test coverage and the claims in the last release notes; how secrets are handled; why the deploy broke twice this week."></textarea></label>
        <label>Deadline (optional; shown as overdue after it, never punished automatically)<input type="date" name="deadline"></label>
        <p><button type="submit">Issue subpoena</button></p>
      </form>

      <h2>Subpoenas outstanding</h2>
      ${due.length ? due.map(subpoenaRow) : html`<div class="card muted">None.</div>`}

      <h2>Hearings</h2>
      ${hearings.length
        ? hearings.map(
            (h) => html`<a class="card row" href="/panel/h/${h.id}">
              <div class="meta"><span class="pill ${h.reported ? "done" : hearingState(h) === "failed" ? "failed" : "running"}">${hearingState(h)}</span><span>${h.witness}</span><span>${h.calledBy === "owner" ? "subpoena" : "petition"}</span><span>${timeAgo(h.createdAt)}</span></div>
              <div class="row-title">${h.project}</div>
            </a>`,
          )
        : html`<div class="card muted">No hearings yet.</div>`}

      <h2>Open findings</h2>
      ${findings.length ? findings.map((f) => findingCard(f, HOME)) : html`<div class="card muted">None open.</div>`}

      ${inForce.length ? html`<h2>Sanctions in force</h2>${inForce.map((s) => sanctionCard(s, HOME))}` : ""}
    `,
    { nav: "oversight", refreshSeconds: running ? 15 : undefined },
  );
}

function memberCard(t: TurnRecord, chair = false): Raw {
  return html`<div class="card ${chair ? "synthesis" : t.kind === "error" ? "error" : ""}">
    <div class="turn-head"><strong>${chair ? `Chair: ${t.counselorId}` : t.counselorId}</strong><span class="small muted">${t.model ?? ""}</span></div>
    <div class="body">${t.kind === "error" ? t.content : markdown(t.content)}</div>
  </div>`;
}

async function hearingPage(env: HubEnv, id: string, url: URL): Promise<Response> {
  const hearing = await getHearing(env.DB, id);
  const summary = hearing && (await getSessionSummary(env.DB, id));
  if (!hearing || !summary) return page("Not found", html`<h1>Hearing not found</h1><p><a href="${HOME}">Back to oversight</a></p>`, { status: 404, nav: "oversight" });
  const [turns, questions, testimony, report, findings, sanctions] = await Promise.all([
    listTurns(env.DB, id),
    listQuestions(env.DB, id),
    listTestimony(env.DB, id),
    getReport(env.DB, id),
    listFindings(env.DB, { hearingId: id }),
    listSanctions(env.DB, { hearingId: id }),
  ]);
  const here = `/panel/h/${id}`;
  const state = hearingState(hearing);
  const rounds = Math.max(1, ...turns.map((t) => t.round), ...testimony.map((t) => t.round));
  const roundBlocks = Array.from({ length: rounds }, (_, i) => i + 1).map((r) => {
    const asked = questions.filter((q) => q.round === r - 1);
    const answers = testimony.filter((t) => t.round === r);
    const chair = turns.find((t) => t.round === r && t.kind === "synthesis");
    const members = turns.filter((t) => t.round === r && t.kind !== "synthesis");
    const mine = questions.filter((q) => q.round === r);
    return html`<h2>Round ${r}${r === 1 ? ": opening statement" : ": testimony"}</h2>
      ${r === 1
        ? html`<div class="card"><div class="meta"><b>${hearing.witness}</b><span>witness-supplied</span></div><div class="body">${markdown(summary.brief.context ?? "")}</div></div>`
        : html`<div class="card">
            ${asked.map((q) => {
              const a = answers.find((x) => x.question === q.id);
              return html`<h4>${q.id}: ${q.ask}</h4>
                ${q.demand ? html`<div class="small muted">Demanded: ${q.demand}</div>` : ""}
                ${a
                  ? html`<div class="meta"><span class="pill ${a.disposition === "answered" ? "ok" : "warn"}">${a.disposition}</span></div><div class="body">${markdown(a.answer)}</div>${a.evidence ? html`<details><summary>Evidence offered</summary><pre><code>${a.evidence}</code></pre></details>` : ""}`
                  : html`<div class="meta"><span class="pill bad">unanswered</span></div>`}`;
            })}
          </div>`}
      ${chair ? memberCard(chair, true) : ""}
      ${members.length ? html`<details><summary>${members.length} member answer(s)</summary>${members.map((t) => memberCard(t))}</details>` : ""}
      ${mine.length ? html`<div class="card"><b>Questions put to the witness</b><ol>${mine.map((q) => html`<li><b>${q.id}</b> ${q.ask}${q.demand ? html` <span class="muted">(produce: ${q.demand})</span>` : ""}${q.from.length ? html` <span class="small muted">· ${q.from.join(", ")}</span>` : ""}</li>`)}</ol></div>` : ""}`;
  });

  return page(
    `Hearing: ${hearing.project}`,
    html`
      <p class="small"><a href="${HOME}">← Oversight</a></p>
      <h1>Oversight hearing: ${hearing.project}</h1>
      ${flash(url)}
      <div class="meta"><span class="pill ${hearing.reported ? "done" : state === "failed" ? "failed" : "running"}">${state}</span><span>witness ${hearing.witness}</span><span>${hearing.calledBy === "owner" ? "called by subpoena" : "the witness petitioned"}</span><span>${timeAgo(hearing.createdAt)}</span><a href="/panel/s/${id}">raw session</a></div>
      <div class="card"><b>Scope</b><div class="body">${markdown(hearing.scope)}</div></div>
      ${report
        ? html`<h2>Report</h2>
            <div class="card">
              <div class="meta">${Object.entries(report.votes).map(([m, v]) => html`<span>${m}: <b>${v ?? "no valid vote"}</b></span>`)}</div>
              <p>${report.inconclusive ? "The vote was inconclusive (too few valid votes), so no sanction is proposed." : report.proposed && report.proposed !== "none" ? html`The committee proposes <b>${SANCTION_LABEL[report.proposed]}</b>.` : "The committee proposes no sanction."}</p>
            </div>
            ${sanctions.map((s) => sanctionCard(s, here))}
            <h2>Findings (${findings.length})</h2>
            ${findings.length ? findings.map((f) => findingCard(f, here, false)) : html`<div class="card muted">No findings.</div>`}`
        : ""}
      ${roundBlocks}
    `,
    { nav: "oversight", refreshSeconds: state === "under way" ? 10 : undefined },
  );
}
