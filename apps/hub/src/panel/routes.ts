import type { TurnRecord } from "@open-counselor/core";
import { availableCounselors } from "../counselors/registry.js";
import type { HubEnv } from "../env.js";
import { getSessionSummary, listTurns } from "../ledger.js";
import { formatTokens, html, markdown, page, timeAgo, type Raw } from "./html.js";
import { counselorStats, listSessions, sessionExtras, statusFromEvent, totals } from "./queries.js";
import { checkLoginToken, clearCookie, hasValidSession, issueCookie, panelConfigured } from "./session-cookie.js";
import { handleSettings } from "./settings.js";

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

  if (request.method === "POST") {
    // Same-origin check on top of SameSite=Strict cookies.
    const origin = request.headers.get("origin");
    if (origin && origin !== url.origin) return new Response("Forbidden", { status: 403 });
  }

  if (path === "/panel/login") {
    if (request.method === "POST") {
      const form = await request.formData();
      const submitted = String(form.get("token") ?? "");
      if (submitted && (await checkLoginToken(token, submitted))) {
        return redirect("/panel", { "set-cookie": await issueCookie(token) });
      }
      return loginPage("That token didn't match.", 401);
    }
    if (await hasValidSession(request, token)) return redirect("/panel");
    return loginPage();
  }

  if (path === "/panel/logout" && request.method === "POST") {
    return redirect("/panel/login", { "set-cookie": clearCookie() });
  }

  if (!(await hasValidSession(request, token))) return redirect("/panel/login");
  const settings = await handleSettings(request, env, url, path);
  if (settings) return settings;
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });

  if (path === "/panel") return sessionsPage(env, url);
  if (path === "/panel/counselors") return counselorsPage(env);
  const m = /^\/panel\/s\/([^/]+)$/.exec(path);
  if (m && UUID.test(m[1])) return sessionPage(env, m[1]);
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

function statusPill(status: string): Raw {
  return html`<span class="pill ${status}">${status}</span>`;
}

async function sessionsPage(env: HubEnv, url: URL): Promise<Response> {
  const q = url.searchParams.get("q")?.trim().slice(0, 200) || undefined;
  const before = url.searchParams.get("before") || undefined;
  const [rows, t] = await Promise.all([listSessions(env.DB, { q, before, limit: PAGE_SIZE + 1 }), totals(env.DB)]);
  const more = rows.length > PAGE_SIZE;
  const shown = rows.slice(0, PAGE_SIZE);
  const anyRunning = shown.some((r) => r.status === "running");

  const nextHref = more
    ? `/panel?${new URLSearchParams({ ...(q ? { q } : {}), before: shown[shown.length - 1].createdAt })}`
    : null;

  return page(
    "Sessions",
    html`
      <h1>Sessions</h1>
      <div class="stats">
        <div class="stat"><b>${t.sessions}</b><span>sessions</span></div>
        <div class="stat"><b>${t.last24h}</b><span>last 24 hours</span></div>
        <div class="stat"><b>${t.opinions}</b><span>opinions</span></div>
        <div class="stat"><b>${formatTokens(t.tokens)}</b><span>tokens</span></div>
      </div>
      <form class="search" method="get" action="/panel">
        <input type="search" name="q" value="${q ?? ""}" placeholder="Search cases">
        <button type="submit">Search</button>
      </form>
      ${shown.length === 0
        ? html`<div class="card muted">${q ? "No sessions match that search." : "No sessions yet. Sessions appear here when an agent calls convene."}</div>`
        : shown.map(
            (r) => html`<a class="card row" href="/panel/s/${r.id}">
              <div class="meta">${statusPill(r.status)}<span class="pill mode">${r.mode}</span><span>${timeAgo(r.createdAt)}</span></div>
              <div class="row-title">${r.title}</div>
              <div class="meta">
                <span>${r.seeker}</span>
                <span>${r.opinions}/${r.council.length} answered${r.errors ? html` · <span style="color:var(--bad)">${r.errors} error${r.errors > 1 ? "s" : ""}</span>` : ""}</span>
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

async function sessionPage(env: HubEnv, sessionId: string): Promise<Response> {
  const summary = await getSessionSummary(env.DB, sessionId);
  if (!summary) {
    return page("Not found", html`<h1>Session not found</h1><p><a href="/panel">Back to sessions</a></p>`, { status: 404, nav: "sessions" });
  }
  const [turns, extras] = await Promise.all([listTurns(env.DB, sessionId), sessionExtras(env.DB, sessionId, summary.caseId)]);
  const status = statusFromEvent(summary.lastEvent);
  const synthesis = turns.filter((t) => t.kind === "synthesis");
  const opinions = turns.filter((t) => t.kind === "opinion" || (t.kind === "error" && t.counselorId !== "moderator"));
  const moderatorErrors = turns.filter((t) => t.kind === "error" && t.counselorId === "moderator");
  const waiting = summary.council.filter((id) => !opinions.some((t) => t.counselorId === id));
  const b = summary.brief;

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

      ${synthesis.length || moderatorErrors.length ? html`<h2>Synthesis</h2>${synthesis.map(turnCard)}${moderatorErrors.map(turnCard)}` : ""}

      <h2>Opinions</h2>
      ${opinions.length ? opinions.map(turnCard) : html`<div class="card muted">No opinions yet.</div>`}

      <h2>Case</h2>
      <div class="card">
        <dl class="brief">
          <dt>Problem</dt><dd>${b.problem}</dd>
          ${b.context ? html`<dt>Context</dt><dd>${b.context}</dd>` : ""}
          ${b.attempts ? html`<dt>Already tried</dt><dd>${b.attempts}</dd>` : ""}
          ${b.constraints ? html`<dt>Constraints</dt><dd>${b.constraints}</dd>` : ""}
          <dt>Question</dt><dd>${b.question}</dd>
        </dl>
        ${extras.redactions.length
          ? html`<p class="small muted">${extras.redactions.length} likely secret(s) were redacted before this case was shared or stored.</p>`
          : ""}
      </div>

      ${extras.decisions.length
        ? html`<h2>Decision</h2>${extras.decisions.map(
            (d) => html`<div class="card"><strong>${d.decision}</strong>${d.reason ? html`<p class="muted">${d.reason}</p>` : ""}<div class="small muted">${timeAgo(d.createdAt)}</div></div>`,
          )}`
        : ""}
      ${extras.outcomes.length
        ? html`<h2>Outcome</h2>${extras.outcomes.map((o) => html`<div class="card">${o.outcome}<div class="small muted">${timeAgo(o.createdAt)}</div></div>`)}`
        : ""}

      <h2>Timeline</h2>
      <div class="card">
        <ol class="timeline">
          ${extras.events.map(
            (e) => html`<li><time datetime="${e.createdAt}">${e.createdAt.slice(11, 19)} UTC</time><span>${e.event}${e.detail ? html` <span class="muted">· ${e.detail}</span>` : ""}</span></li>`,
          )}
        </ol>
        <p class="small muted">Session ${sessionId} · started ${summary.createdAt.replace("T", " ").slice(0, 19)} UTC</p>
      </div>
    `,
    { nav: "sessions", refreshSeconds: status === "running" ? 5 : undefined },
  );
}

async function counselorsPage(env: HubEnv): Promise<Response> {
  const stats = await counselorStats(env.DB);
  const available = await availableCounselors(env);
  const availableIds = new Set(available.map((c) => c.id));
  const neverUsed = available.filter((c) => !stats.some((s) => s.counselorId === c.id));

  return page(
    "Counselors",
    html`
      <h1>Usage stats</h1>
      <p class="muted">Who has sat on councils, how often they answered or failed, and the tokens they used. To change who sits, go to <a href="/panel/council">Council</a>.</p>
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
