import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Removes the runner's own secrets from CLI output before it leaves this
 * machine. A counselor CLI can read files (Codex's read-only sandbox still
 * allows reads), so a prompt-injected case could try to make it print its own
 * login. Every string value in the CLIs' credential files, plus the runner
 * token, is scrubbed from answers and error messages.
 */

export const DEFAULT_CREDENTIAL_FILES = [
  ".codex/auth.json",
  ".gemini/oauth_creds.json",
  ".gemini/google_accounts.json",
  ".config/gemini/oauth_creds.json",
  ".claude/.credentials.json",
];

const MIN_SECRET_LENGTH = 12;

function collectStrings(value: unknown, out: Set<string>) {
  if (typeof value === "string") {
    if (value.length >= MIN_SECRET_LENGTH && !/^\s|\s$/.test(value)) out.add(value);
  } else if (Array.isArray(value)) {
    for (const v of value) collectStrings(v, out);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectStrings(v, out);
  }
}

export async function loadSecrets(extra: string[] = [], files = DEFAULT_CREDENTIAL_FILES, home = homedir()): Promise<string[]> {
  const found = new Set<string>(extra.filter((s) => s && s.length >= MIN_SECRET_LENGTH));
  for (const rel of files) {
    try {
      const text = await readFile(join(home, rel), "utf8");
      try {
        collectStrings(JSON.parse(text), found);
      } catch {
        // Not JSON: treat each non-trivial line as a secret.
        for (const line of text.split("\n")) if (line.trim().length >= MIN_SECRET_LENGTH) found.add(line.trim());
      }
    } catch {
      // File absent: that CLI isn't logged in here, nothing to scrub.
    }
  }
  // Longest first so a secret that contains another is removed whole.
  return [...found].sort((a, b) => b.length - a.length);
}

export function scrub(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) if (out.includes(s)) out = out.split(s).join("[REDACTED:runner-credential]");
  return out;
}
