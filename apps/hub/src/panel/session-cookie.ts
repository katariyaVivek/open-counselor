import { safeEqual } from "../auth.js";

/**
 * Owner login for the control panel. The owner pastes PANEL_TOKEN once; the
 * hub sets a signed, HttpOnly cookie. The signing key is derived from the
 * token itself, so rotating PANEL_TOKEN logs every browser out.
 */

export const COOKIE_NAME = "__Host-oc_panel";
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const MIN_TOKEN_LENGTH = 32;

const enc = new TextEncoder();

async function signingKey(panelToken: string): Promise<CryptoKey> {
  const material = await crypto.subtle.digest("SHA-256", enc.encode(`open-counselor-panel-cookie:${panelToken}`));
  return crypto.subtle.importKey("raw", material, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

function b64url(buf: ArrayBuffer): string {
  let s = "";
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sign(panelToken: string, payload: string): Promise<string> {
  return b64url(await crypto.subtle.sign("HMAC", await signingKey(panelToken), enc.encode(payload)));
}

export function panelConfigured(panelToken: string | undefined): panelToken is string {
  return typeof panelToken === "string" && panelToken.length >= MIN_TOKEN_LENGTH;
}

export async function checkLoginToken(panelToken: string, submitted: string): Promise<boolean> {
  return safeEqual(submitted.trim(), panelToken);
}

/** Set-Cookie header value for a fresh login. */
export async function issueCookie(panelToken: string, nowMs = Date.now()): Promise<string> {
  const expires = Math.floor(nowMs / 1000) + SESSION_TTL_SECONDS;
  const value = `${expires}.${await sign(panelToken, `v1.${expires}`)}`;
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

export async function hasValidSession(request: Request, panelToken: string, nowMs = Date.now()): Promise<boolean> {
  const raw = readCookie(request, COOKIE_NAME);
  if (!raw) return false;
  const [expStr, mac] = raw.split(".");
  const expires = Number(expStr);
  if (!Number.isInteger(expires) || !mac || expires * 1000 < nowMs) return false;
  return safeEqual(mac, await sign(panelToken, `v1.${expires}`));
}
