import { flashOf, panel } from "./helpers.js";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { hasValidSession, issueCookie } from "../src/panel/session-cookie.js";
import { TEST_PANEL_TOKEN, TEST_TOKEN } from "./constants.js";

const hub = (exports as unknown as { default: { fetch: typeof fetch } }).default;
const BASE = "https://hub.test";

let cookie = "";
let sessionId = "";

async function get(path: string, withCookie = true) {
  return hub.fetch(new Request(`${BASE}${path}`, { headers: withCookie ? { cookie } : {}, redirect: "manual" }));
}

async function panelCookie(): Promise<string | null> {
  const login = await hub.fetch(
    new Request(`${BASE}/panel/login`, {
      method: "POST",
      body: new URLSearchParams({ token: TEST_PANEL_TOKEN }),
      headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE },
      redirect: "manual",
    }),
  );
  return login.status === 303 ? (login.headers.get("set-cookie") ?? "").split(";")[0] : null;
}

beforeAll(async () => {
  cookie = (await panelCookie()) ?? "";
  expect(cookie).not.toBe("");

  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${TEST_TOKEN}` } },
    fetch: (input, init) => hub.fetch(new Request(input, init)),
  });
  const client = new Client({ name: "panel-test", version: "0" });
  await client.connect(transport);
  const res = await client.callTool({
    name: "convene",
    arguments: {
      kind: "decision",
      title: "XSS probe <script>alert(1)</script>",
      problem: "A case whose text tries to inject markup into the panel, to check that every field is escaped when shown.",
      question: "Does the panel escape it?",
      constraints: "None <b>bold</b>",
      context: "token = abcdefghijklmnop1234",
      counselors: ["mock-a", "mock-b", "mock-broken"],
      wait_seconds: 20,
    },
  });
  sessionId = (res.structuredContent as { session_id: string }).session_id;
});

describe("panel auth", () => {
  it("redirects to login without a session", async () => {
    const res = await get("/panel", false);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/panel/login");
  });

  it("rejects a wrong token", async () => {
    const res = await hub.fetch(
      new Request(`${BASE}/panel/login`, {
        method: "POST",
        body: new URLSearchParams({ token: "wrong" }),
        headers: { "content-type": "application/x-www-form-urlencoded" },
      }),
    );
    expect(res.status).toBe(401);
  });

  it("rejects cross-origin posts", async () => {
    const res = await hub.fetch(
      new Request(`${BASE}/panel/login`, {
        method: "POST",
        body: new URLSearchParams({ token: TEST_PANEL_TOKEN }),
        headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example" },
      }),
    );
    expect(res.status).toBe(403);
  });

  it("issues secure cookies that expire, can't be forged, and name a revocable sign-in", async () => {
    const db = (env as unknown as { DB: D1Database }).DB;
    const setCookie = await issueCookie(db, TEST_PANEL_TOKEN, undefined, Date.parse("2026-01-01T00:00:00Z"));
    expect(setCookie).toMatch(/HttpOnly; Secure; SameSite=Strict/);
    const value = setCookie.split(";")[0];
    const req = (c: string) => new Request(BASE, { headers: { cookie: c } });
    expect(await hasValidSession(req(value), TEST_PANEL_TOKEN, db, Date.parse("2026-01-02T00:00:00Z"))).toBe(true);
    expect(await hasValidSession(req(value), TEST_PANEL_TOKEN, db, Date.parse("2026-03-01T00:00:00Z"))).toBe(false);
    expect(await hasValidSession(req(value), "a-different-panel-token-0123456789", db, Date.parse("2026-01-02T00:00:00Z"))).toBe(false);
    const [name, v] = value.split("=");
    const [sid, exp, mac] = v.split(".");
    const later = `${name}=${sid}.${Number(exp) + 999999}.${mac}`;
    expect(await hasValidSession(req(later), TEST_PANEL_TOKEN, db, Date.parse("2026-01-02T00:00:00Z"))).toBe(false);
    const otherSid = `${name}=AAAAAAAAAAAAAAAAAAAAAA.${exp}.${mac}`;
    expect(await hasValidSession(req(otherSid), TEST_PANEL_TOKEN, db, Date.parse("2026-01-02T00:00:00Z"))).toBe(false);
    // A cookie from before sign-ins were recorded (v1: expiry.mac) no longer works.
    expect(await hasValidSession(req(`${name}=${exp}.${mac}`), TEST_PANEL_TOKEN, db, Date.parse("2026-01-02T00:00:00Z"))).toBe(false);
  });

  it("logs out, and the cookie stops working even if it was copied", async () => {
    const p = await panel();
    expect((await p.get("/panel")).status).toBe(200);
    const res = await p.post("/panel/logout", {});
    expect(res.status).toBe(303);
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
    const after = await p.get("/panel");
    expect(after.status).toBe(303);
    expect(after.headers.get("location")).toBe("/panel/login");
  });

  it("signs out everywhere", async () => {
    const [a, b] = [await panel(), await panel()];
    const page = await (await a.get("/panel/connections")).text();
    expect(page).toContain("Sign out everywhere");
    expect((await a.post("/panel/logout-everywhere", {})).status).toBe(303);
    expect((await a.get("/panel")).status).toBe(303);
    expect((await b.get("/panel")).status).toBe(303);
    cookie = (await panelCookie()) ?? ""; // later tests sign in again
  });

  it("throttles wrong tokens per client, refusing even the right one while over the limit", async () => {
    const attempt = (token: string, ip: string) =>
      hub.fetch(new Request(`${BASE}/panel/login`, {
        method: "POST",
        body: new URLSearchParams({ token }),
        headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE, "cf-connecting-ip": ip },
        redirect: "manual",
      }));
    for (let i = 0; i < 10; i++) expect((await attempt(`wrong-${i}`, "203.0.113.7")).status).toBe(401);
    expect((await attempt(TEST_PANEL_TOKEN, "203.0.113.7")).status).toBe(429);
    expect((await attempt(TEST_PANEL_TOKEN, "203.0.113.8")).status).toBe(303); // another client is unaffected
    const authorize = await hub.fetch(new Request(`${BASE}/authorize/login`, {
      method: "POST",
      body: new URLSearchParams({ token: TEST_PANEL_TOKEN, next: "/authorize?x=1" }),
      headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE, "cf-connecting-ip": "203.0.113.7" },
      redirect: "manual",
    }));
    expect(authorize.status).toBe(429); // the connect sign-in shares the budget
  });

  it("throttles wrong tokens across the hub", async () => {
    const db = (env as unknown as { DB: D1Database }).DB;
    const now = new Date().toISOString();
    await db.batch(Array.from({ length: 100 }, (_, i) => db.prepare("INSERT INTO login_failures (created_at, client) VALUES (?, ?)").bind(now, `seeded-${i}`)));
    const res = await hub.fetch(new Request(`${BASE}/panel/login`, {
      method: "POST",
      body: new URLSearchParams({ token: TEST_PANEL_TOKEN }),
      headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE, "cf-connecting-ip": "198.51.100.1" },
      redirect: "manual",
    }));
    expect(res.status).toBe(429);
    await db.prepare("DELETE FROM login_failures WHERE client LIKE 'seeded-%'").run();
  });

  it("refuses a cross-site POST that carries no Origin", async () => {
    const res = await hub.fetch(new Request(`${BASE}/panel/logout`, {
      method: "POST",
      headers: { cookie, "sec-fetch-site": "cross-site" },
      redirect: "manual",
    }));
    expect(res.status).toBe(403);
  });
});

describe("panel pages", () => {
  it("lists sessions with security headers", async () => {
    const res = await get("/panel");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(res.headers.get("cache-control")).toBe("no-store");
    // Browsers must send a real Origin on the login form post (no-referrer would send "null").
    expect(res.headers.get("referrer-policy")).toBe("same-origin");
    const body = await res.text();
    expect(body).toContain(`/panel/s/${sessionId}`);
    expect(body).toContain("XSS probe &lt;script&gt;");
    expect(body).not.toContain("<script>alert(1)</script>");
    expect(body).not.toContain("Get started"); // the checklist goes once there's a session
  });

  it("searches cases", async () => {
    const hit = await (await get("/panel?q=XSS")).text();
    expect(hit).toContain(sessionId);
    const miss = await (await get("/panel?q=nothing-matches-this")).text();
    expect(miss).toContain("No sessions match");
  });

  it("shows a session: synthesis, opinions, errors, case, timeline", async () => {
    const res = await get(`/panel/s/${sessionId}`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain("<script>alert(1)</script>");
    expect(body).toContain("Synthesis · moderated by mock-a");
    expect(body).toContain("mock-b");
    expect(body).toContain("mock counselor failure");
    expect(body).toContain("[REDACTED:assigned-secret]");
    expect(body).not.toContain("abcdefghijklmnop1234");
    expect(body).toContain("round_completed");
    expect(body).toContain("1 likely secret(s) were redacted");
  });

  it("returns 404 for unknown sessions", async () => {
    expect((await get("/panel/s/00000000-0000-0000-0000-000000000000")).status).toBe(404);
    expect((await get("/panel/s/not-a-uuid")).status).toBe(404);
  });

  it("records an outcome from the panel and counts it", async () => {
    const p = await panel();
    const page0 = await (await p.get(`/panel/s/${sessionId}`)).text();
    expect(page0).toContain("Record how it turned out");
    const bad = await p.post(`/panel/s/${sessionId}/outcome`, { followed: "yes", verdict: "helped", outcome: "" });
    expect(flashOf(bad)).toContain("Say what happened");
    const form = new URLSearchParams({ followed: "partly", verdict: "helped", outcome: "Escaping held up <img src=x onerror=alert(1)>; kept the panel as is." });
    form.append("credit", "mock-a");
    form.append("credit", "not-on-council");
    const ok = await p.post(`/panel/s/${sessionId}/outcome`, form);
    expect(ok.headers.get("location")).toContain(`/panel/s/${sessionId}?ok=`);
    const page1 = await (await p.get(`/panel/s/${sessionId}`)).text();
    expect(page1).toContain("counsel helped");
    expect(page1).toContain("partly followed");
    expect(page1).toContain("Credit: mock-a");
    expect(page1).not.toContain("not-on-council</div>");
    expect(page1).not.toContain("<img src=x");
    expect(await (await p.get("/panel")).text()).toContain("counsel helped");
    expect(await (await p.get("/panel/counselors")).text()).toContain("credited 1×");
  });

  it("shows counselor stats", async () => {
    const body = await (await get("/panel/counselors")).text();
    expect(body).toContain("mock-a");
    expect(body).toContain("mock-broken");
    expect(body).toContain("Available now");
  });
});
