import { safeEqual } from "../auth.js";

/**
 * Owner login for the control panel. The owner pastes PANEL_TOKEN once; the
 * hub records a sign-in in panel_sessions and sets a signed, HttpOnly cookie
 * naming it. A sign-in stops working when it expires, when the owner logs out
 * or signs out everywhere (the row is revoked), or when PANEL_TOKEN rotates
 * (the signing key is derived from it).
 *
 * Failed token attempts are throttled per client and across the hub, so the
 * token can't be guessed at speed from the login forms.
 */

export const COOKIE_NAME = "__Host-oc_panel";
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const MIN_TOKEN_LENGTH = 32;

/** Failed attempts allowed in the window, per client and for the whole hub. */
export const LOGIN_WINDOW_SECONDS = 15 * 60;
export const MAX_FAILURES_PER_CLIENT = 10;
export const MAX_FAILURES_TOTAL = 100;

const enc = new TextEncoder();

async function signingKey(panelToken: string): Promise<CryptoKey> {
  const material = await crypto.subtle.digest("SHA-256", enc.encode(`open-counselor-panel-cookie:${panelToken}`));
  return crypto.subtle.importKey("raw", material, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

function b64url(buf: ArrayBuffer | Uint8Array): string {
  let s = "";
  for (const b of buf instanceof Uint8Array ? buf : new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sign(panelToken: string, payload: string): Promise<string> {
  return b64url(await crypto.subtle.sign("HMAC", await signingKey(panelToken), enc.encode(payload)));
}

async function sha256Hex(s: string): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function panelConfigured(panelToken: string | undefined): panelToken is string {
  return typeof panelToken === "string" && panelToken.length >= MIN_TOKEN_LENGTH;
}

/** Where a login attempt comes from, hashed: the ledger never keeps addresses. */
async function clientKey(request: Request): Promise<string> {
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  return (await sha256Hex(`open-counselor-login:${ip}`)).slice(0, 32);
}

export type LoginCheck = { ok: true } | { ok: false; throttled: boolean };

/**
 * Checks a submitted panel token, refusing outright while the client or the
 * hub as a whole is over its failure budget (so even a right guess fails then).
 */
export async function checkLogin(db: D1Database, request: Request, panelToken: string, submitted: string, nowMs = Date.now()): Promise<LoginCheck> {
  const client = await clientKey(request);
  const since = new Date(nowMs - LOGIN_WINDOW_SECONDS * 1000).toISOString();
  const row = await db
    .prepare("SELECT COUNT(*) AS total, SUM(client = ?) AS mine FROM login_failures WHERE created_at >= ?")
    .bind(client, since)
    .first<{ total: number; mine: number | null }>();
  if ((row?.mine ?? 0) >= MAX_FAILURES_PER_CLIENT || (row?.total ?? 0) >= MAX_FAILURES_TOTAL) return { ok: false, throttled: true };
  if (submitted && (await safeEqual(submitted.trim(), panelToken))) return { ok: true };
  await db.batch([
    db.prepare("INSERT INTO login_failures (created_at, client) VALUES (?, ?)").bind(new Date(nowMs).toISOString(), client),
    db.prepare("DELETE FROM login_failures WHERE created_at < ?").bind(new Date(nowMs - 24 * 3600 * 1000).toISOString()),
  ]);
  return { ok: false, throttled: false };
}

export const LOGIN_THROTTLED = "Too many wrong tokens. Wait 15 minutes and try again.";

/** Records a sign-in and returns the Set-Cookie header value for it. */
export async function issueCookie(db: D1Database, panelToken: string, request?: Request, nowMs = Date.now()): Promise<string> {
  const sid = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const expires = Math.floor(nowMs / 1000) + SESSION_TTL_SECONDS;
  await db
    .prepare("INSERT INTO panel_sessions (id, created_at, expires_at, revoked_at, user_agent) VALUES (?, ?, ?, NULL, ?)")
    .bind(sid, new Date(nowMs).toISOString(), new Date(expires * 1000).toISOString(), (request?.headers.get("user-agent") ?? "").slice(0, 200) || null)
    .run();
  const value = `${sid}.${expires}.${await sign(panelToken, `v2.${sid}.${expires}`)}`;
  return `${COOKIE_NAME}=${value}; Path=/; Max-Age=${SESSION_TTL_SECONDS}; HttpOnly; Secure; SameSite=Strict`;
}

export function clearCookie(): string {
  return `${COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;
}

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

/** The sign-in id a request's cookie carries, if its signature and expiry hold (not checked against D1). */
async function signedSession(request: Request, panelToken: string, nowMs: number): Promise<string | null> {
  const raw = readCookie(request, COOKIE_NAME);
  if (!raw) return null;
  const [sid, expStr, mac, extra] = raw.split(".");
  const expires = Number(expStr);
  if (extra !== undefined || !sid || !mac || !Number.isInteger(expires) || expires * 1000 < nowMs) return null;
  return (await safeEqual(mac, await sign(panelToken, `v2.${sid}.${expires}`))) ? sid : null;
}

export async function hasValidSession(request: Request, panelToken: string, db: D1Database, nowMs = Date.now()): Promise<boolean> {
  const sid = await signedSession(request, panelToken, nowMs);
  if (!sid) return false;
  const row = await db
    .prepare("SELECT 1 AS ok FROM panel_sessions WHERE id = ? AND revoked_at IS NULL AND expires_at > ?")
    .bind(sid, new Date(nowMs).toISOString())
    .first<{ ok: number }>();
  return !!row;
}

/** Revokes this request's sign-in (log out). */
export async function revokeSession(request: Request, panelToken: string, db: D1Database, nowMs = Date.now()): Promise<void> {
  const sid = await signedSession(request, panelToken, nowMs);
  if (sid) await db.prepare("UPDATE panel_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(new Date(nowMs).toISOString(), sid).run();
}

/** Revokes every sign-in (sign out everywhere). Returns how many were live. */
export async function revokeAllSessions(db: D1Database, nowMs = Date.now()): Promise<number> {
  const now = new Date(nowMs).toISOString();
  const res = await db.prepare("UPDATE panel_sessions SET revoked_at = ? WHERE revoked_at IS NULL AND expires_at > ?").bind(now, now).run();
  return res.meta.changes ?? 0;
}

export interface PanelSignIn {
  id: string;
  createdAt: string;
  expiresAt: string;
  userAgent: string | null;
}

/** Live sign-ins, newest first, for the panel. */
export async function listSignIns(db: D1Database, nowMs = Date.now()): Promise<PanelSignIn[]> {
  const { results } = await db
    .prepare("SELECT id, created_at, expires_at, user_agent FROM panel_sessions WHERE revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 50")
    .bind(new Date(nowMs).toISOString())
    .all<{ id: string; created_at: string; expires_at: string; user_agent: string | null }>();
  return results.map((r) => ({ id: r.id, createdAt: r.created_at, expiresAt: r.expires_at, userAgent: r.user_agent }));
}

/**
 * Same-origin check for POSTs, on top of SameSite=Strict cookies. A browser
 * sends Origin on form posts; when it doesn't, Sec-Fetch-Site must not say the
 * request came from another site.
 */
export function crossSitePost(request: Request, url: URL): boolean {
  if (request.method !== "POST") return false;
  const origin = request.headers.get("origin");
  if (origin) return origin !== url.origin;
  const site = request.headers.get("sec-fetch-site");
  return site !== null && site !== "same-origin" && site !== "none";
}
