import { legacySeekerNames } from "../auth.js";
import type { HubEnv } from "../env.js";
import {
  AGENT_NAME,
  createSeekerToken,
  getLimits,
  listSeekerTokens,
  resetsIn,
  revokeSeekerToken,
  setLimits,
  setPaused,
  usageToday,
  type Limits,
  type Usage,
} from "../limits.js";
import { disconnectApp, listConnectedApps } from "../oauth.js";
import { back, str } from "./forms.js";
import { formatTokens, html, timeAgo, type Raw } from "./html.js";

/**
 * Agents (seeker tokens), daily limits and the pause switch. Shown at the top
 * of the Connections page; the pause banner also shows on the Sessions page.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RETURN_TO = new Set(["/panel", "/panel/connections"]);

/** Handles agent, limit and pause forms; null when the path isn't one of them. */
export async function handleAgents(
  request: Request,
  env: HubEnv,
  url: URL,
  path: string,
  connections: (extra: Raw) => Promise<Response>,
): Promise<Response | null> {
  if (request.method !== "POST") return null;
  if (path === "/panel/connections/agents") {
    const name = str(await request.formData(), "name", 40);
    if (!AGENT_NAME.test(name)) return back("/panel/connections#agents", { err: "Use letters, digits, dots, dashes or underscores for the agent's name." });
    const { token } = await createSeekerToken(env.DB, name);
    // Rendered directly (not redirected), so the token appears only in this response.
    return connections(newTokenCard(name, token, url.origin));
  }
  if (path === "/panel/connections/agents/revoke") {
    const id = str(await request.formData(), "id", 40);
    const done = UUID.test(id) && (await revokeSeekerToken(env.DB, id));
    return back("/panel/connections#agents", done ? { ok: "Token revoked. That agent can't call the hub any more." } : { err: "That token was already revoked." });
  }
  if (path === "/panel/connections/apps/disconnect") {
    const clientId = str(await request.formData(), "client_id", 300);
    const done = clientId !== "" && (await disconnectApp(env, url.origin, clientId));
    return back("/panel/connections#agents", done ? { ok: "Disconnected. That app has to sign in again to use the council." } : { err: "That app was already disconnected." });
  }
  if (path === "/panel/limits") {
    const form = await request.formData();
    const parsed = (["rounds_per_agent", "rounds_total", "tokens_per_day"] as const).map((k) => limitValue(str(form, k, 12), k === "tokens_per_day" ? 1e10 : 10_000));
    if (parsed.some((v) => v === undefined)) return back("/panel/connections#limits", { err: "Limits must be whole numbers above zero, or empty for no limit." });
    const [roundsPerAgent, roundsTotal, tokensPerDay] = parsed as Array<number | null>;
    await setLimits(env.DB, { roundsPerAgent, roundsTotal, tokensPerDay });
    return back("/panel/connections#limits", { ok: "Limits saved." });
  }
  if (path === "/panel/pause") {
    const form = await request.formData();
    const paused = str(form, "paused", 1) === "1";
    const to = str(form, "return", 40);
    await setPaused(env.DB, paused);
    return back(RETURN_TO.has(to) ? to : "/panel/connections", {
      ok: paused ? "Councils paused. New rounds are refused and running sessions stop at their next step." : "Councils resumed.",
    });
  }
  return null;
}

/** null = no limit; undefined = invalid. */
function limitValue(raw: string, max: number): number | null | undefined {
  if (raw === "") return null;
  if (!/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  return n >= 1 && n <= max ? n : undefined;
}

function newTokenCard(name: string, token: string, origin: string): Raw {
  return html`<div class="card synthesis" id="new-token">
    <p><b>Token for ${name}</b></p>
    <p class="small muted">Shown only now; only a hash is kept. Give it to the agent, then leave this page.</p>
    <pre class="copy">${token}</pre>
    <p class="small"><b>Claude Code:</b></p>
    <pre class="copy">claude mcp add --transport http open-counselor ${origin}/mcp --header "Authorization: Bearer ${token}"</pre>
    <p class="small muted">Any other MCP client: URL <code>${origin}/mcp</code>, header <code>Authorization: Bearer &lt;token&gt;</code>.</p>
  </div>`;
}

const limitText = (used: number, limit: number | null, fmt = (n: number) => String(n)) => (limit === null ? `${fmt(used)} (no limit)` : `${fmt(used)} of ${fmt(limit)}`);

/** Usage and pause state for the Sessions page header. */
export async function pauseBanner(env: HubEnv): Promise<Raw> {
  const [limits, usage] = await Promise.all([getLimits(env.DB), usageToday(env.DB)]);
  return html`${limits.paused ? pausedNotice("/panel") : ""}
    <p class="small muted">Today: ${limitText(usage.roundsTotal, limits.roundsTotal)} rounds${usage.tokens || limits.tokensPerDay !== null ? ` · ${limitText(usage.tokens, limits.tokensPerDay, formatTokens)} API tokens` : ""} · <a href="/panel/connections#limits">limits</a></p>`;
}

function pausedNotice(returnTo: string): Raw {
  return html`<div class="notice"><b>Councils are paused.</b> Agents get a refusal instead of counsel, and running sessions stopped at their next step.
    <form method="post" action="/panel/pause" style="margin-top:8px"><input type="hidden" name="paused" value="0"><input type="hidden" name="return" value="${returnTo}"><button class="small">Resume councils</button></form></div>`;
}

export async function agentsSections(env: HubEnv, origin: string): Promise<Raw> {
  const [tokens, limits, usage, apps] = await Promise.all([
    listSeekerTokens(env.DB),
    getLimits(env.DB),
    usageToday(env.DB),
    listConnectedApps(env, origin),
  ]);
  const legacy = legacySeekerNames(env.SEEKER_TOKENS);
  const active = tokens.filter((t) => !t.revokedAt);
  const revoked = tokens.filter((t) => t.revokedAt);
  const today = (name: string) => usage.roundsByAgent.get(name) ?? 0;

  return html`
    <h2 id="agents">Agents</h2>
    <p class="muted small">Each agent that asks for counsel has its own name, daily count and off switch, so you can see who convened what, limit it, and cut it off.</p>
    ${apps.map(
      (a) => html`<div class="card"><div class="controls" style="justify-content:space-between;margin:0">
        <span><b>${a.agent}</b> <span class="small muted">${a.clientName} · ${today(a.agent)} round${today(a.agent) === 1 ? "" : "s"} today · last used ${a.lastUsedAt ? timeAgo(a.lastUsedAt) : "never"} · connected ${timeAgo(a.connectedAt)} · returns to ${a.redirectHost}</span></span>
        <form method="post" action="/panel/connections/apps/disconnect"><input type="hidden" name="client_id" value="${a.clientId}"><button class="small danger">Disconnect</button></form>
      </div></div>`,
    )}
    ${active.map(
      (t) => html`<div class="card"><div class="controls" style="justify-content:space-between;margin:0">
        <span><b>${t.name}</b> <span class="small muted">${today(t.name)} round${today(t.name) === 1 ? "" : "s"} today · last used ${t.lastUsedAt ? timeAgo(t.lastUsedAt) : "never"} · created ${timeAgo(t.createdAt)}</span></span>
        <form method="post" action="/panel/connections/agents/revoke"><input type="hidden" name="id" value="${t.id}"><button class="small danger">Revoke</button></form>
      </div></div>`,
    )}
    ${legacy.length
      ? html`<div class="card"><p class="small" style="margin:0"><b>${legacy.join(", ")}</b> <span class="muted">· ${legacy.map((n) => `${today(n)} today`).join(", ")} · from the <code>SEEKER_TOKENS</code> secret</span></p>
          <p class="small muted">To manage it here: create a token with the same name, switch the agent to it, then remove the secret (Cloudflare dashboard: the Worker's Settings, Variables and Secrets; or <code>wrangler secret delete SEEKER_TOKENS</code>).</p></div>`
      : ""}
    ${!active.length && !legacy.length && !apps.length ? html`<div class="card muted">No agents yet. Connect an app below.</div>` : ""}
    <details class="card" ${active.length || legacy.length || apps.length ? "" : "open"}>
      <summary>Connect an app (Claude, ChatGPT, Codex, Antigravity)</summary>
      <p class="small">Add this hub as a connector or MCP server with this URL, then sign in when it asks:</p>
      <pre class="copy">${origin}/mcp</pre>
      <ul class="small">
        <li><b>Claude</b> (web, app, Claude Code on the web): Settings, Connectors, Add custom connector.</li>
        <li><b>ChatGPT</b>: add a custom MCP server (under Plugins, or Settings, Apps with Developer mode).</li>
        <li><b>Codex CLI</b>: <code>codex mcp add open-counselor --url ${origin}/mcp</code>, then <code>codex mcp login open-counselor</code>.</li>
        <li><b>Antigravity</b>: add <code>"open-counselor": {"serverUrl": "${origin}/mcp"}</code> to its MCP config.</li>
      </ul>
      <p class="small muted">You'll sign in here with your panel token, see which app is asking, and pick the agent name it uses.</p>
    </details>
    <details class="card">
      <summary>Create a token instead (scripts, CI)</summary>
      <form class="controls" method="post" action="/panel/connections/agents">
        <input type="text" name="name" placeholder="Name, e.g. claude-code-phone" maxlength="40" pattern="[A-Za-z0-9._\\-]{1,40}" required>
        <button class="small">Create token</button>
      </form>
      <p class="small muted">The name is recorded on every case this agent opens. Reusing a name (to rotate a token) keeps its history and daily count together.</p>
      ${revoked.length
        ? html`<h4>Revoked</h4>${revoked.map((t) => html`<p class="small muted">${t.name} · created ${timeAgo(t.createdAt)} · revoked ${timeAgo(t.revokedAt!)}</p>`)}`
        : ""}
    </details>

    <h2 id="limits">Daily limits</h2>
    ${limits.paused ? pausedNotice("/panel/connections") : ""}
    ${limitsCard(limits, usage)}`;
}

function limitsCard(limits: Limits, usage: Usage): Raw {
  const field = (name: string, label: string, value: number | null, hint: string) =>
    html`<label>${label}<input type="number" name="${name}" min="1" step="1" value="${value === null ? "" : String(value)}" placeholder="no limit"><span class="small muted">${hint}</span></label>`;
  return html`<div class="card">
    <p class="small">Today: <b>${limitText(usage.roundsTotal, limits.roundsTotal)}</b> rounds · <b>${limitText(usage.tokens, limits.tokensPerDay, formatTokens)}</b> API tokens · resets at 00:00 UTC (${resetsIn()})</p>
    <p class="small muted">A round is one pass of the council: each <code>convene</code>, and each <code>follow_up</code>. Limits are checked when a round starts; one already running always finishes.</p>
    <form class="stack" method="post" action="/panel/limits">
      ${field("rounds_per_agent", "Rounds per agent per day", limits.roundsPerAgent, "Stops one runaway agent from using up your subscriptions.")}
      ${field("rounds_total", "Rounds per day, all agents", limits.roundsTotal, "")}
      ${field("tokens_per_day", "API tokens per day", limits.tokensPerDay, "Counts tokens reported by API counselors (e.g. a paid OpenAI key). Subscription (Codex) turns don't report tokens.")}
      <button>Save limits</button>
    </form>
    ${limits.paused
      ? ""
      : html`<form method="post" action="/panel/pause" style="margin-top:12px"><input type="hidden" name="paused" value="1"><input type="hidden" name="return" value="/panel/connections">
          <button class="small danger">Pause all councils</button> <span class="small muted">Refuses new rounds and stops running sessions. Undo any time.</span></form>`}
  </div>`;
}
