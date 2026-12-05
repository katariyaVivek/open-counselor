/** Bearer-token auth for seekers. Fails closed when no tokens are configured. */

export type AuthResult = { ok: true; seeker: string } | { ok: false; status: number; message: string };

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

export async function authenticate(request: Request, rawTokens: string | undefined): Promise<AuthResult> {
  const tokens = parseSeekerTokens(rawTokens);
  if (!tokens) {
    return { ok: false, status: 503, message: "Hub has no seeker tokens configured (set the SEEKER_TOKENS secret)." };
  }
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) return { ok: false, status: 401, message: "Missing bearer token." };
  let seeker: string | null = null;
  // Compare against every token so timing doesn't reveal which one matched.
  for (const [token, name] of tokens) {
    if ((await safeEqual(match[1], token)) && seeker === null) seeker = name;
  }
  return seeker ? { ok: true, seeker } : { ok: false, status: 401, message: "Invalid bearer token." };
}
