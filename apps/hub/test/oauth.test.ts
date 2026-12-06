import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { MAX_REGISTRATIONS_PER_DAY } from "../src/oauth.js";
import { TEST_PANEL_TOKEN } from "./constants.js";
import { BASE, flashOf, hub, kase, panel, sleep } from "./helpers.js";

const db = (env as unknown as { DB: D1Database }).DB;
const REDIRECT = "https://app.example/callback";

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

async function pkce() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return { verifier, challenge };
}

async function register(name = "Test App"): Promise<Response> {
  return hub.fetch(
    new Request(`${BASE}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: name, redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
    }),
  );
}

function authorizeUrl(clientId: string, challenge: string, state: string): string {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    scope: "council",
    resource: `${BASE}/mcp`,
  });
  return `/authorize?${q}`;
}

const cookiesOf = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]);

/** Signs in through the connect page and returns the cookie jar plus the consent page. */
async function reachConsent(path: string) {
  const loginPage = await hub.fetch(new Request(`${BASE}${path}`, { redirect: "manual" }));
  expect(loginPage.status).toBe(200);
  const loginHtml = await loginPage.text();
  expect(loginHtml).toContain("Test App");
  expect(loginHtml).toContain("Sign in to your hub");

  const login = await hub.fetch(
    new Request(`${BASE}/authorize/login`, {
      method: "POST",
      body: new URLSearchParams({ token: TEST_PANEL_TOKEN, next: path }),
      headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE },
      redirect: "manual",
    }),
  );
  expect(login.status).toBe(303);
  expect(login.headers.get("location")).toBe(path);
  const jar = cookiesOf(login);

  const consent = await hub.fetch(new Request(`${BASE}${path}`, { headers: { cookie: jar.join("; ") }, redirect: "manual" }));
  expect(consent.status).toBe(200);
  jar.push(...cookiesOf(consent)); // the consent binding cookie
  const page = await consent.text();
  const handle = /name="handle" value="([^"]+)"/.exec(page)?.[1];
  expect(handle).toBeTruthy();
  return { jar, page, csp: consent.headers.get("content-security-policy") ?? "", handle: handle! };
}

function decide(jar: string[], fields: Record<string, string>) {
  return hub.fetch(
    new Request(`${BASE}/authorize`, {
      method: "POST",
      body: new URLSearchParams(fields),
      headers: { cookie: jar.join("; "), origin: BASE, "content-type": "application/x-www-form-urlencoded" },
      redirect: "manual",
    }),
  );
}

async function exchange(clientId: string, code: string, verifier: string) {
  const res = await hub.fetch(
    new Request(`${BASE}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT,
        client_id: clientId,
        code_verifier: verifier,
        resource: `${BASE}/mcp`,
      }),
    }),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { access_token: string; refresh_token: string; token_type: string; scope: string };
}

async function mcpWith(token: string) {
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: (input, init) => hub.fetch(new Request(input, init)),
  });
  const client = new Client({ name: "oauth-test", version: "0" });
  await client.connect(transport);
  return client;
}

describe("OAuth connector", () => {
  it("publishes discovery metadata and challenges unauthenticated MCP calls", async () => {
    const challenge = await hub.fetch(new Request(`${BASE}/mcp`, { method: "POST", body: "{}" }));
    expect(challenge.status).toBe(401);
    const www = challenge.headers.get("www-authenticate") ?? "";
    expect(www).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`);

    const pr = (await (await hub.fetch(new Request(`${BASE}/.well-known/oauth-protected-resource/mcp`))).json()) as Record<string, unknown>;
    expect(pr.resource).toBe(`${BASE}/mcp`);
    expect(pr.authorization_servers).toEqual([BASE]);

    const as = (await (await hub.fetch(new Request(`${BASE}/.well-known/oauth-authorization-server`))).json()) as Record<string, unknown>;
    expect(as.issuer).toBe(BASE);
    expect(as.authorization_endpoint).toBe(`${BASE}/authorize`);
    expect(as.token_endpoint).toBe(`${BASE}/oauth/token`);
    expect(as.registration_endpoint).toBe(`${BASE}/oauth/register`);
    expect(as.code_challenge_methods_supported).toContain("S256");
  });

  it("connects an app end to end: register, sign in, allow, exchange, convene as the agent, disconnect", async () => {
    const reg = await register();
    expect(reg.status).toBe(201);
    const { client_id: clientId } = (await reg.json()) as { client_id: string };
    const { verifier, challenge } = await pkce();
    const path = authorizeUrl(clientId, challenge, "state-123");

    // Arriving from the app's site, the page hops once to recover the SameSite=Strict cookie.
    const bounced = await hub.fetch(new Request(`${BASE}${path}`, { headers: { "sec-fetch-site": "cross-site" }, redirect: "manual" }));
    expect(bounced.status).toBe(200);
    expect(bounced.headers.get("refresh")).toBe(`0;url=${path}`);

    const { jar, page, csp, handle } = await reachConsent(path);
    expect(page).toContain("Connect Test App to your council?");
    expect(page).toContain("isn't verified");
    expect(page).toContain("app.example");
    expect(page).toContain('value="test-app"'); // suggested from the app's name
    expect(csp).toContain("form-action 'self' https://app.example");

    // The handle alone isn't enough: without the binding cookie the approval is refused.
    const panelOnly = jar.filter((c) => c.startsWith("__Host-oc_panel="));
    const stolen = await decide(panelOnly, { handle, decision: "allow", agent: "test-app" });
    expect(stolen.status).not.toBe(302);

    expect((await decide(jar, { handle, decision: "allow", agent: "two words" })).status).toBe(400);

    const allowed = await decide(jar, { handle, decision: "allow", agent: "my-chatgpt" });
    expect(allowed.status).toBe(302);
    const back = new URL(allowed.headers.get("location")!);
    expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
    expect(back.searchParams.get("state")).toBe("state-123");
    const code = back.searchParams.get("code")!;
    expect(code).toBeTruthy();

    const tokens = await exchange(clientId, code, verifier);
    expect(tokens.token_type.toLowerCase()).toBe("bearer");
    expect(tokens.refresh_token).toBeTruthy();

    const client = await mcpWith(tokens.access_token);
    const s = (await client.callTool({ name: "convene", arguments: { ...kase, counselors: ["mock-a", "mock-b"], wait_seconds: 20 } }))
      .structuredContent as { session_id: string; status: string };
    expect(s.status).toBe("done");
    const seeker = await db
      .prepare("SELECT c.seeker FROM sessions s JOIN cases c ON c.id = s.case_id WHERE s.id = ?")
      .bind(s.session_id)
      .first<string>("seeker");
    expect(seeker).toBe("my-chatgpt");

    await sleep(50); // last-used is written in the background
    const p = await panel();
    const list = await (await p.get("/panel/connections")).text();
    expect(list).toContain("my-chatgpt");
    expect(list).toContain("Test App");
    expect(list).toContain("returns to app.example");
    expect(list).not.toContain("last used never");
    expect(list).toContain(`${BASE}/mcp`); // the connect guide

    // Connecting again remembers the agent name.
    const again = await reachConsent(authorizeUrl(clientId, challenge, "state-456"));
    expect(again.page).toContain('value="my-chatgpt"');

    expect(flashOf(await p.post("/panel/connections/apps/disconnect", { client_id: clientId }))).toContain("Disconnected");
    const refused = await hub.fetch(new Request(`${BASE}/mcp`, { method: "POST", headers: { authorization: `Bearer ${tokens.access_token}` }, body: "{}" }));
    expect(refused.status).toBe(401);
    const refresh = await hub.fetch(
      new Request(`${BASE}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId }),
      }),
    );
    expect(refresh.status).toBe(400);
    expect(await (await p.get("/panel/connections")).text()).not.toContain("returns to app.example");
    expect(flashOf(await p.post("/panel/connections/apps/disconnect", { client_id: clientId }))).toContain("already disconnected");
  });

  it("sends a denial back to the app", async () => {
    const { client_id: clientId } = (await (await register()).json()) as { client_id: string };
    const { challenge } = await pkce();
    const { jar, handle } = await reachConsent(authorizeUrl(clientId, challenge, "s-deny"));
    const denied = await decide(jar, { handle, decision: "deny" });
    expect(denied.status).toBe(302);
    const back = new URL(denied.headers.get("location")!);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("s-deny");
  });

  it("refuses bad sign-in links and wrong tokens", async () => {
    const { client_id: clientId } = (await (await register()).json()) as { client_id: string };
    const { challenge } = await pkce();
    const path = authorizeUrl(clientId, challenge, "s");
    const post = (fields: Record<string, string>) =>
      hub.fetch(
        new Request(`${BASE}/authorize/login`, {
          method: "POST",
          body: new URLSearchParams(fields),
          headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE },
          redirect: "manual",
        }),
      );
    expect((await post({ token: TEST_PANEL_TOKEN, next: "https://evil.example/" })).status).toBe(400);
    expect((await post({ token: TEST_PANEL_TOKEN, next: "/authorize?x=//evil" })).status).toBe(400);
    expect((await post({ token: "wrong", next: path })).status).toBe(401);
    const cross = await hub.fetch(
      new Request(`${BASE}/authorize/login`, {
        method: "POST",
        body: new URLSearchParams({ token: TEST_PANEL_TOKEN, next: path }),
        headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example" },
      }),
    );
    expect(cross.status).toBe(403);
    // An unknown client never reaches the sign-in page.
    const unknown = await hub.fetch(new Request(`${BASE}${authorizeUrl("nope", challenge, "s")}`));
    expect(unknown.status).toBe(400);
  });

  it("caps app registrations per day", async () => {
    const now = new Date().toISOString();
    const have = (await db.prepare("SELECT COUNT(*) AS n FROM config_events WHERE event = 'oauth_app_registered' AND created_at >= ?").bind(now.slice(0, 10)).first<number>("n")) ?? 0;
    for (let i = have; i < MAX_REGISTRATIONS_PER_DAY; i++) {
      expect((await register(`App ${i}`)).status).toBe(201);
    }
    const over = await register("One too many");
    expect(over.status).toBe(429);
  });
});
