/**
 * Token helpers for seekers (agents). Requests to /mcp are authenticated by
 * the OAuth provider (see oauth.ts): OAuth access tokens, then panel tokens
 * and the SEEKER_TOKENS secret through its external-token hook.
 */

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
