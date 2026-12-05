/** Runner settings, all from environment variables (see apps/runner/README.md). */

export interface RunnerConfig {
  hubUrl: string;
  token: string;
  counselors: string[];
  maxConcurrency: number;
  codexBin: string;
  codexModel?: string;
  geminiBin: string;
  geminiModel?: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RunnerConfig {
  const hubUrl = (env.OC_HUB_URL ?? "").replace(/\/+$/, "");
  const token = env.OC_RUNNER_TOKEN ?? "";
  if (!/^https?:\/\//.test(hubUrl)) throw new Error("OC_HUB_URL must be the hub's https:// URL");
  if (token.length < 16) throw new Error("OC_RUNNER_TOKEN is missing or too short");
  return {
    hubUrl,
    token,
    counselors: (env.OC_COUNSELORS ?? "codex,gemini-cli").split(",").map((s) => s.trim()).filter(Boolean),
    maxConcurrency: Math.max(1, Number(env.OC_MAX_CONCURRENCY ?? 2) || 2),
    codexBin: env.OC_CODEX_BIN ?? "codex",
    codexModel: env.OC_CODEX_MODEL || undefined,
    geminiBin: env.OC_GEMINI_BIN ?? "gemini",
    geminiModel: env.OC_GEMINI_MODEL || undefined,
  };
}

/** wss://host/runner from https://host */
export function runnerSocketUrl(hubUrl: string): string {
  return `${hubUrl.replace(/^http/, "ws")}/runner`;
}
