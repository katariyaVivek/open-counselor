import { AuthorizationError, CimdFetchError, type AuthRequest, type ConsentDescription } from "@cloudflare/workers-oauth-provider";
import type { HubEnv } from "../env.js";
import { AGENT_NAME } from "../limits.js";
import { agentForClient, OWNER, oauthApi, recordConnectedApp, SCOPE } from "../oauth.js";
import { html, page } from "./html.js";
import { checkLogin, crossSitePost, hasValidSession, issueCookie, LOGIN_THROTTLED, panelConfigured } from "./session-cookie.js";

/**
 * /authorize: where an app (Claude, ChatGPT, Codex, Antigravity...) sends the
 * owner to connect to the hub. The owner signs in with the panel token, sees
 * which app is asking and where its sign-in returns to, names the agent the
 * app will act as, and allows or denies. The app then gets OAuth tokens that
 * act as that agent: same daily limits, same pause switch, revocable in
 * Connections, Agents.
 */

const cantConnect = (message: string, status = 400) =>
  page("Can't connect", html`<div class="login"><h1>Can't connect this app</h1><p class="notice">${message}</p><p class="small muted">Start connecting again from the app.</p></div>`, {
    status,
    nav: null,
  });

export async function handleConnect(request: Request, env: HubEnv): Promise<Response> {
  const url = new URL(request.url);
  if (!panelConfigured(env.PANEL_TOKEN)) return cantConnect("This hub's panel isn't set up yet (the PANEL_TOKEN secret is missing).", 503);
  // Same-origin check on top of SameSite=Strict cookies and the consent handle.
  if (crossSitePost(request, url)) return new Response("Forbidden", { status: 403 });
  try {
    if (url.pathname === "/authorize/login" && request.method === "POST") return await login(request, env);
    if (url.pathname !== "/authorize") return new Response("Not found", { status: 404 });
    if (request.method === "GET") return await showConsent(request, env, url);
    if (request.method === "POST") return await decide(request, env, url);
    return new Response("Method not allowed", { status: 405 });
  } catch (err) {
    if (err instanceof AuthorizationError && err.redirectTo) return Response.redirect(err.redirectTo, 302);
    if (err instanceof AuthorizationError) return cantConnect(err.description || "This sign-in request isn't valid.");
    if (err instanceof CimdFetchError) return cantConnect("This app could not be verified: its published details couldn't be fetched.");
    throw err;
  }
}

async function showConsent(request: Request, env: HubEnv, url: URL): Promise<Response> {
  const oauth = oauthApi(env, url.origin);
  const authRequest = await oauth.parseAuthRequest(request); // throws for a bad request, before anything is stored
  const details = await oauth.describeConsent(authRequest);

  if (!(await hasValidSession(request, env.PANEL_TOKEN!, env.DB))) {
    // Arriving from the app's site, the browser holds back the panel's SameSite=Strict cookie.
    // One hop from this site brings it back, so a signed-in owner isn't asked for the token again.
    if (request.headers.get("sec-fetch-site") === "cross-site") return bounce(url);
    return loginPage(details, `${url.pathname}${url.search}`);
  }

  const consent = await oauth.beginConsent(authRequest);
  const agent = (await agentForClient(env.DB, authRequest.clientId)) ?? suggestAgent(details.clientName);
  const res = consentPage(details, consent.handle, agent, redirectOrigin(authRequest));
  consent.headers.forEach((value, key) => res.headers.append(key, value));
  return res;
}

async function decide(request: Request, env: HubEnv, url: URL): Promise<Response> {
  if (!(await hasValidSession(request, env.PANEL_TOKEN!, env.DB))) return cantConnect("Your sign-in expired. Start connecting again from the app.", 401);
  const form = await request.formData();
  const handle = String(form.get("handle") ?? "");
  const oauth = oauthApi(env, url.origin);

  if (form.get("decision") !== "allow") {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  const agent = String(form.get("agent") ?? "").trim();
  if (!AGENT_NAME.test(agent)) {
    return cantConnect("Use letters, digits, dots, dashes or underscores for the agent's name (up to 40).");
  }
  const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
  const details = await oauth.describeConsent(approved.request);
  const { redirectTo } = await oauth.completeAuthorization({
    request: approved.request, // from storage, not from the form
    userId: OWNER,
    metadata: { agent, clientName: details.clientName, redirectHost: details.redirectHost },
    scope: [SCOPE],
    props: { seeker: agent },
  });
  await recordConnectedApp(env.DB, { clientId: approved.request.clientId, agent, clientName: details.clientName, redirectHost: details.redirectHost });
  approved.headers.set("location", redirectTo);
  return new Response(null, { status: 302, headers: approved.headers });
}

async function login(request: Request, env: HubEnv): Promise<Response> {
  const panelToken = env.PANEL_TOKEN!;
  const form = await request.formData();
  const next = String(form.get("next") ?? "");
  // Only ever back to this page, with its OAuth query.
  if (!next.startsWith("/authorize?") || next.includes("//")) return cantConnect("That sign-in link isn't valid.");
  const check = await checkLogin(env.DB, request, panelToken, String(form.get("token") ?? ""));
  if (!check.ok) {
    const message = check.throttled ? LOGIN_THROTTLED : "That token didn't match.";
    return page("Sign in", html`<div class="login"><h1>Sign in to your hub</h1><p class="notice">${message}</p>${loginForm(next)}</div>`, {
      status: check.throttled ? 429 : 401,
      nav: null,
    });
  }
  const cookie = await issueCookie(env.DB, panelToken, request);
  return new Response(null, { status: 303, headers: { location: next, "set-cookie": cookie, "cache-control": "no-store" } });
}

/** A same-site hop back to this URL, without script (the panel's CSP allows none). */
function bounce(url: URL): Response {
  const target = `${url.pathname}${url.search}`;
  return page(
    "Connecting",
    html`<div class="login"><p class="muted">Checking your sign-in…</p><p class="small"><a href="${target}">Continue</a></p></div>`,
    { nav: null, headers: { refresh: `0;url=${target}` } },
  );
}

function loginForm(next: string) {
  return html`<form class="stack" method="post" action="/authorize/login">
    <input type="hidden" name="next" value="${next}">
    <label>Panel token <input type="password" name="token" autocomplete="current-password" required></label>
    <button>Sign in</button>
  </form>`;
}

function loginPage(details: ConsentDescription, next: string): Response {
  return page(
    "Sign in",
    html`<div class="login">
      <h1>Sign in to your hub</h1>
      <p><b>${details.clientName}</b> wants to connect to your council. Sign in with your panel token first; you'll then choose whether to allow it.</p>
      ${loginForm(next)}
      <p class="small muted">The same token as the control panel. This browser stays signed in for 30 days.</p>
    </div>`,
    { nav: null },
  );
}

function consentPage(d: ConsentDescription, handle: string, agent: string, formTarget: string): Response {
  const who = d.clientDomain
    ? html`Published by <b>${d.clientDomain}</b>.`
    : html`This app registered itself, so its name isn't verified: check where it sends you back to.`;
  return page(
    `Connect ${d.clientName}`,
    html`<div class="login">
      <h1>Connect ${d.clientName} to your council?</h1>
      <p>${who}</p>
      <p>After you allow it, you go back to <b>${d.redirectHost}</b>.</p>
      ${d.redirectIsLoopback
        ? html`<p class="notice"><b>This sends access to an app on a computer</b> (${d.redirectHost}). Allow it only if you just started connecting from an app on that computer, such as Codex or Claude Code.</p>`
        : ""}
      <div class="card">
        <p class="small" style="margin-top:0">It will be able to:</p>
        <ul class="small">
          <li>convene councils and ask follow-ups, within your daily limits</li>
          <li>read past sessions and record how counsel turned out</li>
        </ul>
        <p class="small muted">It can't change your council, keys or settings. Disconnect it any time in Connections, Agents.</p>
      </div>
      <form class="stack" method="post" action="/authorize">
        <input type="hidden" name="handle" value="${handle}">
        <label>Agent name <input type="text" name="agent" value="${agent}" maxlength="40" pattern="[A-Za-z0-9._\\-]{1,40}" required>
          <span class="small muted">Recorded on every case it opens; it counts toward that agent's daily limit.</span></label>
        <button name="decision" value="allow">Allow</button>
        <button name="decision" value="deny" class="ghost">Deny</button>
      </form>
    </div>`,
    {
      nav: null,
      headers: {
        // After Allow, the browser follows a redirect to the app; form-action must permit it.
        "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self' ${formTarget}; frame-ancestors 'none'; base-uri 'none'`,
      },
    },
  );
}

/** The origin (or private-use scheme) the approval redirects to, for the consent page's form-action. */
function redirectOrigin(r: AuthRequest): string {
  try {
    const u = new URL(r.redirectUri);
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : `${u.protocol}`;
  } catch {
    return "'none'";
  }
}

/** "Claude" → "claude", "ChatGPT Codex" → "chatgpt-codex". */
export function suggestAgent(clientName: string): string {
  const slug = clientName
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 40);
  return slug || "app";
}

