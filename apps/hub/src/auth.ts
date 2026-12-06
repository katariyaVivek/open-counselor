import { findSeekerToken, SEEKER_TOKEN_PREFIX } from "./limits.js";

/**
 * Bearer-token auth for seekers (agents): tokens created in the panel
 * (stored hashed, revocable) and, for older setups, the SEEKER_TOKENS secret.
 * Fails closed when no token matches.
 */

export type AuthResult =
  | { ok: true; seeker: string; /** Panel token id, for last-used tracking. */ tokenId: string | null }
  | { ok: false; status: number; message: string };

async function sha256(value: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
}

/** Constant-time comparison: hashing first makes both inputs the same length. */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256(a), sha256(b)]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

export function parseSeekerTokens(raw: string | undefined): Map<string, string> | null {
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    const entries = Object.entries(obj).filter(
      (e): e is [string, string] => typeof e[1] === "string" && e[0].length >= 16,
    );
    return entries.length ? new Map(entries) : null;
  } catch {
    return null;
  }
}

/** Agent names from the SEEKER_TOKENS secret, for the panel (never the tokens). */
export function legacySeekerNames(raw: string | undefined): string[] {
  return [...new Set(parseSeekerTokens(raw)?.values() ?? [])];
}

export async function authenticate(request: Request, db: D1Database, rawTokens: string | undefined): Promise<AuthResult> {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) return { ok: false, status: 401, message: "Missing bearer token." };
  const presented = match[1];
  if (presented.startsWith(SEEKER_TOKEN_PREFIX)) {
    const found = await findSeekerToken(db, presented);
    return found
      ? { ok: true, seeker: found.name, tokenId: found.id }
      : { ok: false, status: 401, message: "Invalid or revoked token. The owner can create a new one in the panel (Connections, Agents)." };
  }
  const tokens = parseSeekerTokens(rawTokens);
  if (!tokens) return { ok: false, status: 401, message: "Invalid bearer token. The owner can create one in the panel (Connections, Agents)." };
  let seeker: string | null = null;
  // Compare against every token so timing doesn't reveal which one matched.
  for (const [token, name] of tokens) {
    if ((await safeEqual(presented, token)) && seeker === null) seeker = name;
  }
  return seeker ? { ok: true, seeker, tokenId: null } : { ok: false, status: 401, message: "Invalid bearer token." };
}
