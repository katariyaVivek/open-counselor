import type { OnlineRunner } from "./runners.js";

/**
 * Whether a server's Codex is behind the latest release. OpenAI offers each
 * Codex version only the models it supports, so a model released today shows
 * up in a server's list only once that server's Codex is updated.
 */

const NPM_LATEST = "https://registry.npmjs.org/@openai/codex/latest";
const TTL_MS = 60 * 60_000;
const FAILED_TTL_MS = 10 * 60_000;

let latest: { version: string | null; until: number } | null = null;

/** "codex-cli 0.176.1" -> [0, 176, 1]; null if it carries no x.y.z version. */
export function versionParts(v: string): [number, number, number] | null {
  const m = v.match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** True only when both versions parse and `installed` is the older one. */
export function isOlderVersion(installed: string, newest: string): boolean {
  const a = versionParts(installed);
  const b = versionParts(newest);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

/** The latest Codex CLI release on npm, cached for an hour; null if npm can't be reached. */
export async function latestCodexVersion(fetchImpl: typeof fetch = fetch): Promise<string | null> {
  if (latest && Date.now() < latest.until) return latest.version;
  let version: string | null = null;
  try {
    const res = await fetchImpl(NPM_LATEST, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      const v = ((await res.json()) as { version?: unknown }).version;
      if (typeof v === "string" && /^\d+\.\d+\.\d+$/.test(v)) version = v;
    }
  } catch {
    // npm unreachable: no notice, try again later
  }
  latest = { version, until: Date.now() + (version ? TTL_MS : FAILED_TTL_MS) };
  return version;
}

export interface CodexUpdate {
  /** Codex version the server reports, e.g. "0.176.1". */
  installed: string;
  latest: string;
}

/** Servers whose Codex is behind the latest release, by runner name. Asks npm only if a server reports a Codex version. */
export async function codexUpdates(runners: OnlineRunner[], fetchImpl: typeof fetch = fetch): Promise<Map<string, CodexUpdate>> {
  const out = new Map<string, CodexUpdate>();
  const installed = runners.flatMap((r) => r.clis.filter((c) => c.cli === "codex" && versionParts(c.version)).map((c) => ({ runner: r.runner, version: c.version })));
  if (!installed.length) return out;
  const newest = await latestCodexVersion(fetchImpl);
  if (!newest) return out;
  for (const { runner, version } of installed) {
    if (isOlderVersion(version, newest)) out.set(runner, { installed: versionParts(version)!.join("."), latest: newest });
  }
  return out;
}

/** For tests. */
export function forgetLatestCodexVersion(): void {
  latest = null;
}
