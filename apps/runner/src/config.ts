import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Runner settings, all from environment variables (see apps/runner/README.md). */

export interface RunnerConfig {
  hubUrl: string;
  token: string;
  /** Which CLIs to offer if installed. */
  clis: string[];
  maxConcurrency: number;
  codexBin: string;
  geminiBin: string;
  geminiModel?: string;
  agyBin: string;
}

/** agy installs to ~/.local/bin, which a systemd service's PATH doesn't include. */
function defaultAgyBin(home = homedir()): string {
  const local = join(home, ".local", "bin", "agy");
  return existsSync(local) ? local : "agy";
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RunnerConfig {
  const hubUrl = (env.OC_HUB_URL ?? "").replace(/\/+$/, "");
  const token = env.OC_RUNNER_TOKEN ?? "";
  if (!/^https?:\/\//.test(hubUrl)) throw new Error("OC_HUB_URL must be the hub's https:// URL");
  if (token.length < 16) throw new Error("OC_RUNNER_TOKEN is missing or too short");
  return {
    hubUrl,
    token,
    clis: (env.OC_CLIS ?? env.OC_COUNSELORS ?? "codex,gemini-cli,antigravity").split(",").map((s) => s.trim()).filter(Boolean),
    maxConcurrency: Math.max(1, Number(env.OC_MAX_CONCURRENCY ?? 3) || 3),
    codexBin: env.OC_CODEX_BIN ?? "codex",
    geminiBin: env.OC_GEMINI_BIN ?? "gemini",
    geminiModel: env.OC_GEMINI_MODEL || undefined,
    agyBin: env.OC_AGY_BIN || defaultAgyBin(),
  };
}

/** wss://host/runner from https://host */
export function runnerSocketUrl(hubUrl: string): string {
  return `${hubUrl.replace(/^http/, "ws")}/runner`;
}
