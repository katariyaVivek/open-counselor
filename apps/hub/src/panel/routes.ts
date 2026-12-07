import { redact, type PackManifest, type TurnRecord } from "@open-counselor/core";
import { availableCounselors } from "../counselors/registry.js";
import type { HubEnv } from "../env.js";
import {
  FOLLOWED,
  FOLLOWED_LABEL,
  getSessionSummary,
  listFollowUps,
  listOutcomes,
  listTurns,
  recordOutcome,
  VERDICT_LABEL,
  VERDICTS,
  type Followed,
  type FollowUpRecord,
  type OutcomeRecord,
  type Verdict,
} from "../ledger.js";
import { formatTokens, html, markdown, page, timeAgo, type Raw } from "./html.js";
import { counselorStats, listSessions, outcomeTotals, sessionExtras, statusFromEvent, totals } from "./queries.js";
import { checkLogin, clearCookie, crossSitePost, hasValidSession, issueCookie, LOGIN_THROTTLED, panelConfigured, revokeAllSessions, revokeSession } from "./session-cookie.js";
import { pauseBanner } from "./agents.js";
import { listSeekerTokens } from "../limits.js";
import { listConnectedApps } from "../oauth.js";
import { flash as flashMessage } from "./forms.js";
import { handleSettings } from "./settings.js";
import { handleOversight } from "./oversight.js";
import { listScrubs, SCRUB_MAX, SCRUB_MIN, scrubSession, type ScrubRecord } from "../scrub.js";

const PAGE_SIZE = 30;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const redirect = (location: string, headers: Record<string, string> = {}) =>
  new Response(null, { status: 303, headers: { location, "cache-control": "no-store", ...headers } });

/** Control panel: owner-only. Read-only views of the ledger, plus settings (council, connections). */
export async function handlePanel(request: Request, env: HubEnv): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/panel";

  if (!panelConfigured(env.PANEL_TOKEN)) {
    return page(
      "Not configured",
      html`<div class="login"><h1>Panel not configured</h1>
        <p class="muted">Set the <code>PANEL_TOKEN</code> secret (at least 32 characters) on this Worker to enable the control panel.</p></div>`,
      { status: 503, nav: null },
    );
  }
  const token = env.PANEL_TOKEN;

  // Same-origin check on top of SameSite=Strict cookies.
  if (crossSitePost(request, url)) return new Response("Forbidden", { status: 403 });

  if (path === "/panel/login") {
    if (request.method === "POST") {
      const form = await request.formData();
      const check = await checkLogin(env.DB, request, token, String(form.get("token") ?? ""));
      if (check.ok) return redirect("/panel", { "set-cookie": await issueCookie(env.DB, token, request) });
      return check.throttled ? loginPage(LOGIN_THROTTLED, 429) : loginPage("That token didn't match.", 401);
    }
    if (await hasValidSession(request, token, env.DB)) return redirect("/panel");
    return loginPage();
  }

  if (path === "/panel/logout" && request.method === "POST") {
    await revokeSession(request, token, env.DB);
    return redirect("/panel/login", { "set-cookie": clearCookie() });
  }

  if (!(await hasValidSession(request, token, env.DB))) return redirect("/panel/login");
  if (path === "/panel/logout-everywhere" && request.method === "POST") {
    await revokeAllSessions(env.DB);
    return redirect("/panel/login", { "set-cookie": clearCookie() });
  }
  const settings = await handleSettings(request, env, url, path);
  if (settings) return settings;
  const oversight = await handleOversight(request, env, url, path);
  if (oversight) return oversight;
  const om = /^\/panel\/s\/([^/]+)\/outcome$/.exec(path);
  if (om && UUID.test(om[1]) && request.method === "POST") return saveOutcome(env, om[1], await request.formData());
  const sm = /^\/panel\/s\/([^/]+)\/scrub$/.exec(path);
  if (sm && UUID.test(sm[1]) && request.method === "POST") return scrub(env, sm[1], await request.formData());
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });

  if (path === "/panel") return sessionsPage(env, url);
  if (path === "/panel/counselors") return counselorsPage(env);
  const m = /^\/panel\/s\/([^/]+)$/.exec(path);
  if (m && UUID.test(m[1])) return sessionPage(env, m[1], url);
  return page("Not found", html`<h1>Not found</h1><p><a href="/panel">Back to sessions</a></p>`, { status: 404, nav: "sessions" });
}

function loginPage(error?: string, status = 200): Response {
  return page(
    "Log in",
    html`<div class="login">
      <h1>Open Counselor</h1>
      <p class="muted">Owner control panel. Paste your panel token.</p>
      ${error ? html`<p class="notice">${error}</p>` : ""}
      <form method="post" action="/panel/login">
        <input type="password" name="token" autocomplete="current-password" placeholder="Panel token" required autofocus>
        <input type="text" name="username" value="owner" autocomplete="username" hidden>
        <button type="submit">Log in</button>
      </form>
    </div>`,
    { status, nav: null },
  );
}

function verdictPill(v: Verdict): Raw {
  const tone = v === "helped" ? "ok" : v === "partly" ? "warn" : "bad";
  return html`<span class="pill ${tone}">${VERDICT_LABEL[v] ?? v}</span>`;
}

function outcomeCard(o: OutcomeRecord): Raw {
  return html`<div class="card">
    <div class="meta">${o.verdict ? verdictPill(o.verdict) : ""}${o.followed ? html`<span class="pill mode">${FOLLOWED_LABEL[o.followed]}</span>` : ""}<span>${timeAgo(o.createdAt)}</span>${o.recordedBy ? html`<span>by ${o.recordedBy}</span>` : ""}</div>
    ${o.decision ? html`<p><b>Decided:</b> ${o.decision}</p>` : ""}
    <div class="body">${markdown(o.outcome)}</div>
    ${o.credit.length ? html`<div class="small muted">Credit: ${o.credit.join(", ")}</div>` : ""}
  </div>`;
}

async function saveOutcome(env: HubEnv, sessionId: string, form: FormData): Promise<Response> {
  const back = (q: Record<string, string>) => redirect(`/panel/s/${sessionId}?${new URLSearchParams(q)}#outcome`);
  const summary = await getSessionSummary(env.DB, sessionId);
  if (!summary) return redirect("/panel");
  const verdict = String(form.get("verdict") ?? "") as Verdict;
  const followed = String(form.get("followed") ?? "") as Followed;
  const outcome = String(form.get("outcome") ?? "").trim().slice(0, 5000);
  const decision = String(form.get("decision") ?? "").trim().slice(0, 2000);
  const credit = form.getAll("credit").map(String).filter((id) => summary.council.includes(id));
  if (!VERDICTS.includes(verdict) || !FOLLOWED.includes(followed)) return back({ err: "Pick whether it was followed and how it turned out." });
  if (outcome.length < 10) return back({ err: "Say what happened (at least a sentence)." });
  await recordOutcome(env.DB, {
    sessionId,
    outcome: redact(outcome).text,
    decision: decision ? redact(decision).text : null,
    verdict,
    followed,
    credit: [...new Set(credit)],
    recordedBy: "owner",
  });
  return back({ ok: "Outcome recorded." });
}

function statusPill(status: string): Raw {
  return html`<span class="pill ${status}">${status}</span>`;
}

/**
 * Shown until the first session: the three steps from a fresh hub to a working
 * council, each ticked off once it's done.
 */
async function gettingStarted(env: HubEnv, origin: string): Promise<Raw> {
  const [counselors, tokens, apps] = await Promise.all([
    availableCounselors(env),
    listSeekerTokens(env.DB),
    listConnectedApps(env, origin).catch(() => []),
  ]);
  const hasCounselors = counselors.length > 0;
  const hasAgent = apps.length > 0 || tokens.some((tk) => !tk.revokedAt);
  const step = (done: boolean, title: string, body: Raw) =>
    html`<li><b>${done ? "✓ " : ""}${title}</b>${done ? html` <span class="pill ok">done</span>` : ""}<div class="small muted">${body}</div></li>`;
  return html`<div class="card" id="getting-started">
    <h2>Get started</h2>
    <ol>
      ${step(
        hasCounselors,
        "Add counselors",
        html`Models from different families make the best council: an API key (a free Gemini key works), a custom provider, or a subscription through a server. <a href="/panel/council/add">Add counselors</a>`,
      )}
      ${step(
        hasAgent,
        "Connect an agent",
        html`Add <code>${origin}/mcp</code> as a connector in your AI app (Claude, Claude Code, ChatGPT, Codex) and sign in, or <a href="/panel/connections#agents">create a token</a> for scripts and CI.`,
      )}
      ${step(
        false,
        "Ask your agent to convene a council",
        html`For example: “Use open-counselor to get a critique of this plan before you start.” The session shows up here.`,
      )}
    </ol>
  </div>`;
}

async function sessionsPage(env: HubEnv, url: URL): Promise<Response> {
  const q = url.searchParams.get("q")?.trim().slice(0, 200) || undefined;
  const before = url.searchParams.get("before") || undefined;
  const [rows, t, banner] = await Promise.all([listSessions(env.DB, { q, before, limit: PAGE_SIZE + 1 }), totals(env.DB), pauseBanner(env)]);
  const more = rows.length > PAGE_SIZE;
  const shown = rows.slice(0, PAGE_SIZE);
  const anyRunning = shown.some((r) => r.status === "running");
  const firstRun = t.sessions === 0 && !q && !before ? await gettingStarted(env, url.origin) : "";

  const nextHref = more
    ? `/panel?${new URLSearchParams({ ...(q ? { q } : {}), before: shown[shown.length - 1].createdAt })}`
    : null;

  return page(
    "Sessions",
    html`
      <h1>Sessions</h1>
      ${flashMessage(url)}
      ${banner}
      ${firstRun}
      <div class="stats">
        <div class="stat"><b>${t.sessions}</b><span>sessions</span></div>
        <div class="stat"><b>${t.last24h}</b><span>last 24 hours</span></div>
        <div class="stat"><b>${t.opinions}</b><span>opinions</span></div>
        <div class="stat"><b>${formatTokens(t.tokens)}</b><span>tokens</span></div>
      </div>
      <form class="search" method="get" action="/panel">
        <input type="search" name="q" value="${q ?? ""}" placeholder="Search cases, counsel, outcomes">
        <button type="submit">Search</button>
      </form>
      ${shown.length === 0
        ? html`<div class="card muted">${q ? "No sessions match that search." : "No sessions yet. Sessions appear here when an agent calls convene."}</div>`
        : shown.map(
            (r) => html`<a class="card row" href="/panel/s/${r.id}">
              <div class="meta">${statusPill(r.status)}<span class="pill mode">${r.mode}</span>${r.verdict ? verdictPill(r.verdict as Verdict) : ""}<span>${timeAgo(r.createdAt)}</span></div>
              <div class="row-title">${r.title}</div>
              <div class="meta">
                <span>${r.seeker}</span>
                <span>${r.opinions}/${r.council.length} answered${r.errors ? html` · <span style="color:var(--bad)">${r.errors} error${r.errors > 1 ? "s" : ""}</span>` : ""}${r.rounds > 1 ? ` · ${r.rounds} rounds` : ""}</span>
                <span>${formatTokens(r.tokens)} tokens</span>
              </div>
            </a>`,
          )}
      ${nextHref ? html`<div class="pager"><a href="${nextHref}">Older sessions →</a></div>` : ""}
    `,
    { nav: "sessions", refreshSeconds: anyRunning && !before ? 10 : undefined },
  );
}

function usageText(t: TurnRecord): string {
  if (!t.usage) return "";
  const total = (t.usage.inputTokens ?? 0) + (t.usage.outputTokens ?? 0);
  return total ? `${formatTokens(t.usage.inputTokens)} in · ${formatTokens(t.usage.outputTokens)} out` : "";
}

function turnCard(t: TurnRecord): Raw {
  if (t.kind === "error") {
    return html`<div class="card error">
      <div class="turn-head"><strong>${t.counselorId}</strong><span class="muted small">unavailable</span></div>
      <div class="body">${t.content}</div>
    </div>`;
  }
  return html`<div class="card ${t.kind === "synthesis" ? "synthesis" : ""}">
    <div class="turn-head">
      <strong>${t.kind === "synthesis" ? `Synthesis · moderated by ${t.counselorId}` : t.counselorId}</strong>
      <span class="muted small">${t.model ?? ""}${usageText(t) ? ` · ${usageText(t)}` : ""}</span>
    </div>
    <div class="body">${markdown(t.content)}</div>
  </div>`;
}

function manifestCard(m: PackManifest) {
  return html`<div class="card">
    ${m.repo || m.commit ? html`<p class="small muted">Base: ${m.repo ?? ""}${m.commit ? html` at <code>${m.commit}</code>` : ""}</p>` : ""}
    <ul class="body">
      ${m.excerpts.map(
        (e) => html`<li><code>${e.path}:${e.startLine}-${e.endLine}</code> <span class="small muted">${e.chars} chars · sha256 ${e.sha256.slice(0, 12)}${e.why ? ` · ${e.why}` : ""}</span></li>`,
      )}
      ${m.diff
        ? html`<li>Diff of ${m.diff.files.length} file(s): ${m.diff.files.map((f, i) => html`${i ? ", " : ""}<code>${f}</code>`)} <span class="small muted">${m.diff.chars} chars · sha256 ${m.diff.sha256.slice(0, 12)}</span></li>`
        : ""}
    </ul>
    ${m.notes ? html`<p class="small"><b>Left out:</b> ${m.notes}</p>` : ""}
    <p class="small muted">The code itself isn't kept: only this list and checksums, so a copy can be verified later.</p>
  </div>`;
}

function followUpCard(f: FollowUpRecord) {
  const u = f.followUp;
  return html`<h2>Round ${f.round}: what the seeker brought back</h2>
    <div class="card">
      <div class="meta"><span>${timeAgo(f.createdAt)}</span><span>by ${f.seeker}</span><span>asked: ${f.council.join(", ")}</span></div>
      <dl class="brief">
        ${u.question ? html`<dt>Question</dt><dd>${u.question}</dd>` : ""}
        ${u.notes ? html`<dt>Notes</dt><dd>${u.notes}</dd>` : ""}
        ${u.evidence ? html`<dt>Evidence</dt><dd><pre class="copy">${u.evidence}</pre></dd>` : ""}
      </dl>
      ${f.redactions.length ? html`<p class="small muted">${f.redactions.length} likely secret(s) were redacted before this was shared or stored.</p>` : ""}
    </div>
    ${f.manifest ? html`<p class="small muted">Code added this round:</p>${manifestCard(f.manifest)}` : ""}`;
}

async function sessionPage(env: HubEnv, sessionId: string, url: URL): Promise<Response> {
  const summary = await getSessionSummary(env.DB, sessionId);
  if (!summary) {
    return page("Not found", html`<h1>Session not found</h1><p><a href="/panel">Back to sessions</a></p>`, { status: 404, nav: "sessions" });
  }
  const [turns, extras, outcomes, followUps, scrubs] = await Promise.all([
    listTurns(env.DB, sessionId),
    sessionExtras(env.DB, sessionId, summary.caseId),
    listOutcomes(env.DB, sessionId),
    listFollowUps(env.DB, sessionId),
    listScrubs(env.DB, sessionId),
  ]);
  const ok = url.searchParams.get("ok")?.slice(0, 200);
  const err = url.searchParams.get("err")?.slice(0, 300);
  const status = statusFromEvent(summary.lastEvent);
  const latest = Math.max(1, ...followUps.map((f) => f.round), ...turns.map((t) => t.round));
  const latestCouncil = followUps.find((f) => f.round === latest)?.council ?? summary.council;
  const answeredNow = turns.filter((t) => t.round === latest && t.kind !== "synthesis").map((t) => t.counselorId);
  const waiting = latestCouncil.filter((id) => !answeredNow.includes(id));
  const b = summary.brief;
  const roundSection = (round: number) => {
    const these = turns.filter((t) => t.round === round);
    const synthesis = these.filter((t) => t.kind === "synthesis" || (t.kind === "error" && t.counselorId === "moderator"));
    const opinions = these.filter((t) => t.kind === "opinion" || (t.kind === "error" && t.counselorId !== "moderator"));
    const f = followUps.find((x) => x.round === round);
    return html`
      ${f ? followUpCard(f) : ""}
      ${synthesis.length ? html`<h2>${latest > 1 ? `Round ${round} synthesis` : "Synthesis"}</h2>${synthesis.map(turnCard)}` : ""}
      <h2>${latest > 1 ? `Round ${round} opinions` : "Opinions"}</h2>
      ${opinions.length ? opinions.map(turnCard) : html`<div class="card muted">No opinions yet.</div>`}`;
  };
  const earlier = Array.from({ length: latest - 1 }, (_, i) => latest - 1 - i);

  return page(
    summary.title,
    html`
      <p class="small"><a href="/panel">← Sessions</a></p>
      <div class="meta">${statusPill(status)}<span class="pill mode">${summary.mode}</span><span>${timeAgo(summary.createdAt)}</span><span>by ${summary.seeker}</span></div>
      <h1>${summary.title}</h1>
      <div class="meta"><span>Council: ${summary.council.join(", ")}</span></div>
      ${status === "running"
        ? html`<p class="notice">The council is still working${waiting.length ? ` (waiting on ${waiting.join(", ")})` : ""}. This page refreshes automatically.</p>`
        : ""}
      ${status === "failed" && summary.lastEventDetail ? html`<p class="notice">Failed: ${summary.lastEventDetail}</p>` : ""}

      ${latest > 1 ? html`<p class="small muted">Round ${latest} of this session: the seeker followed up with evidence the council asked for. Earlier rounds are below.</p>` : ""}
      ${roundSection(latest)}
      ${earlier.map(
        (r) => html`<details class="card">
          <summary>Round ${r}${r === 1 ? " · the original case" : " · follow-up"}</summary>
          ${roundSection(r)}
        </details>`,
      )}

      <h2>Case</h2>
      <div class="card">
        <dl class="brief">
          ${b.kind ? html`<dt>Kind</dt><dd>${b.kind}</dd>` : ""}
          <dt>Problem</dt><dd>${b.problem}</dd>
          ${b.context ? html`<dt>Context</dt><dd>${b.context}</dd>` : ""}
          ${b.evidence ? html`<dt>Evidence</dt><dd><pre class="copy">${b.evidence}</pre></dd>` : ""}
          ${b.attempts ? html`<dt>Already tried</dt><dd>${b.attempts}</dd>` : ""}
          ${b.constraints ? html`<dt>Constraints</dt><dd>${b.constraints}</dd>` : ""}
          <dt>Question</dt><dd>${b.question}</dd>
        </dl>
        ${extras.redactions.length
          ? html`<p class="small muted">${extras.redactions.length} likely secret(s) were redacted before this case was shared or stored.</p>`
          : ""}
      </div>
      ${summary.manifest ? html`<h2>Code shared with the council</h2>${manifestCard(summary.manifest)}` : ""}

      <h2 id="outcome">Outcome</h2>
      ${ok ? html`<p class="ok-note">${ok}</p>` : ""}${err ? html`<p class="notice">${err}</p>` : ""}
      ${outcomes.length ? outcomes.map(outcomeCard) : html`<p class="muted small">No outcome yet. The seeker can record one with <code>record_outcome</code>, or you can here.</p>`}
      ${status === "running"
        ? ""
        : html`<details class="card" ${outcomes.length ? "" : "open"}>
            <summary>${outcomes.length ? "Add to the story" : "Record how it turned out"}</summary>
            <form class="stack" method="post" action="/panel/s/${sessionId}/outcome">
              <label>Was the counsel followed?
                <select name="followed" required><option value="">Choose…</option>${FOLLOWED.map((f) => html`<option value="${f}">${FOLLOWED_LABEL[f]}</option>`)}</select>
              </label>
              <label>How did it turn out?
                <select name="verdict" required><option value="">Choose…</option>${VERDICTS.map((v) => html`<option value="${v}">${VERDICT_LABEL[v]}</option>`)}</select>
              </label>
              <label>What happened, and how do you know?
                <textarea name="outcome" required maxlength="5000" placeholder="e.g. Fixed after following the cache advice; load test p95 went from 900ms to 120ms."></textarea>
              </label>
              <label>What was decided (optional) <input type="text" name="decision" maxlength="2000"></label>
              ${summary.council.length
                ? html`<p class="small muted" style="margin:0">Whose advice proved right?</p>
                  ${summary.council.map((id) => html`<label class="check"><input type="checkbox" name="credit" value="${id}"> ${id}</label>`)}`
                : ""}
              <button>Save outcome</button>
            </form>
          </details>`}

      <h2>Timeline</h2>
      <div class="card">
        <ol class="timeline">
          ${extras.events.map(
            (e) => html`<li><time datetime="${e.createdAt}">${e.createdAt.slice(11, 19)} UTC</time><span>${e.event}${e.detail ? html` <span class="muted">· ${e.detail}</span>` : ""}</span></li>`,
          )}
        </ol>
        <p class="small muted">Session ${sessionId} · started ${summary.createdAt.replace("T", " ").slice(0, 19)} UTC</p>
      </div>

      ${scrubSection(sessionId, scrubs, status === "running")}
    `,
    { nav: "sessions", refreshSeconds: status === "running" ? 5 : undefined },
  );
}

function scrubSection(sessionId: string, scrubs: ScrubRecord[], running: boolean): Raw {
  return html`<h2 id="scrub">Remove a secret</h2>
    ${scrubs.length
      ? html`<div class="card"><p class="small" style="margin-top:0">Scrubbed from this session:</p><ul class="small">${scrubs.map(
          (x) => html`<li>${timeAgo(x.createdAt)}: ${x.needleLen} characters, ${Object.entries(x.counts)
            .filter(([, n]) => typeof n === "number")
            .map(([t, n]) => `${t} ${n}`)
            .join(", ") || "no ledger rows"} <span class="muted">· ${x.reason}</span></li>`,
        )}</ul></div>`
      : ""}
    <details class="card">
      <summary>Scrub text from this session</summary>
      <p class="small muted">If a secret got past redaction, paste the exact text. Every copy in this session's records (case, answers, follow-ups, timeline, outcomes, hearing testimony and findings) and its live state is replaced with <code>[scrubbed]</code>, and any code it still holds is dropped. The change is recorded with your reason and the text's length and hash, never the text. Revoke the secret too: counselors and their providers have already seen it.</p>
      ${running
        ? html`<p class="notice small">The council is still working; scrub once this round finishes.</p>`
        : html`<form class="stack" method="post" action="/panel/s/${sessionId}/scrub">
            <label>Text to remove <input type="password" name="needle" autocomplete="off" required minlength="${String(SCRUB_MIN)}" maxlength="${String(SCRUB_MAX)}"></label>
            <label>Why <input type="text" name="reason" required maxlength="500" placeholder="e.g. AWS key in the evidence, rotated"></label>
            <button class="danger">Scrub</button>
          </form>`}
    </details>`;
}

async function scrub(env: HubEnv, sessionId: string, form: FormData): Promise<Response> {
  const res = await scrubSession(env, sessionId, String(form.get("needle") ?? ""), String(form.get("reason") ?? ""));
  const target = `/panel/s/${sessionId}`;
  if (!res.ok) return redirect(`${target}?err=${encodeURIComponent(res.error)}#scrub`);
  const what = res.rows ? `${res.rows} record(s)` : "no records";
  const live = res.state.changed ? ", the live state" : "";
  const packs = res.state.packsDropped ? `, and dropped the code it still held` : "";
  return redirect(`${target}?ok=${encodeURIComponent(`Scrubbed ${what}${live}${packs}.`)}#scrub`);
}

async function counselorsPage(env: HubEnv): Promise<Response> {
  const [stats, ot] = await Promise.all([counselorStats(env.DB), outcomeTotals(env.DB)]);
  const available = await availableCounselors(env);
  const availableIds = new Set(available.map((c) => c.id));
  const neverUsed = available.filter((c) => !stats.some((s) => s.counselorId === c.id));

  return page(
    "Counselors",
    html`
      <h1>Usage stats</h1>
      <p class="muted">Who has sat on councils, how often they answered or failed, how often their advice was credited in an outcome, and the tokens they used. To change who sits, go to <a href="/panel/council">Council</a>.</p>
      <div class="stats">
        <div class="stat"><b>${ot.sessions}</b><span>sessions with an outcome</span></div>
        <div class="stat"><b>${ot.helped}</b><span>helped</span></div>
        <div class="stat"><b>${ot.partly}</b><span>partly helped</span></div>
        <div class="stat"><b>${ot.noHelp + ot.misleading}</b><span>didn't help or wrong</span></div>
      </div>
      ${stats.map(
        (s) => html`<div class="card">
          <div class="turn-head">
            <strong>${s.counselorId}${availableIds.has(s.counselorId) ? "" : html` <span class="pill mode">retired</span>`}</strong>
            <span class="muted small">last ${timeAgo(s.lastSeen)}</span>
          </div>
          <div class="small muted">${s.model ?? ""}</div>
          <div class="meta" style="margin-top:8px">
            <span>${s.sessions} session${s.sessions === 1 ? "" : "s"}</span>
            <span>${s.opinions} answered</span>
            ${s.syntheses ? html`<span>${s.syntheses} moderated</span>` : ""}
            ${s.credited ? html`<span style="color:var(--ok)">credited ${s.credited}×</span>` : ""}
            <span style="${s.errors ? "color:var(--bad)" : ""}">${s.errors} error${s.errors === 1 ? "" : "s"}</span>
            <span>${formatTokens(s.inputTokens)} in · ${formatTokens(s.outputTokens)} out</span>
          </div>
        </div>`,
      )}
      ${neverUsed.map(
        (c) => html`<div class="card">
          <div class="turn-head"><strong>${c.id}</strong><span class="muted small">not used yet</span></div>
          <div class="small muted">${c.model}</div>
        </div>`,
      )}
      <h2>Available now</h2>
      <div class="card">
        ${available.length
          ? html`<ul class="body">${available.map((c) => html`<li><strong>${c.id}</strong> <span class="muted small">${c.adapter} · ${c.model}</span></li>`)}</ul>`
          : html`<p class="muted">No counselors are configured.</p>`}
      </div>
    `,
    { nav: "council" },
  );
}
