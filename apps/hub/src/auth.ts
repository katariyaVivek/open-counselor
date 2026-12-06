/**
 * Constant-time token comparison. Requests to /mcp are authenticated by the
 * OAuth provider (see oauth.ts): OAuth access tokens, then panel tokens
 * through its external-token hook.
 */

async function sha256(value: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
}

/** Constant-time comparison: hashing first makes both inputs the same length. */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256(a), sha256(b)]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}
