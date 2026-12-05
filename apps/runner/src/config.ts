/** Runner settings, all from environment variables (see apps/runner/README.md). */

export interface RunnerConfig {
  hubUrl: string;
  token: string;
  counselors: string[];
  maxConcurrency: number;
  codexBin: string;
  /** One counselor per entry; empty means a single counselor on Codex's default model. */
  codexModels: CodexVariant[];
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
    codexModels: parseCodexModels(env.OC_CODEX_MODELS ?? env.OC_CODEX_MODEL ?? ""),
    geminiBin: env.OC_GEMINI_BIN ?? "gemini",
    geminiModel: env.OC_GEMINI_MODEL || undefined,
  };
}

export interface CodexVariant {
  /** Counselor id shown on councils, e.g. "gpt-6.2-astra-high". */
  id: string;
  model: string;
  effort?: string;
}

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/;
const EFFORT_RE = /^[a-z]{1,16}$/;

/**
 * Parses OC_CODEX_MODELS: comma-separated `model[:effort]`, most capable first,
 * e.g. "gpt-6.2-astra:high,gpt-6.2-sol:medium,gpt-6.2-luna:low". The first
 * entry leads the hub's default council and writes its synthesis.
 */
export function parseCodexModels(raw: string): CodexVariant[] {
  const out: CodexVariant[] = [];
  for (const entry of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const [model, effort, ...rest] = entry.split(":").map((s) => s.trim());
    if (rest.length || !MODEL_RE.test(model) || (effort !== undefined && !EFFORT_RE.test(effort))) {
      throw new Error(`OC_CODEX_MODELS: bad entry "${entry}" (expected model or model:effort, e.g. gpt-6.2-sol:medium)`);
    }
    const id = (effort ? `${model}-${effort}` : model).toLowerCase().replace(/[^a-z0-9._-]/g, "-").slice(0, 41);
    if (out.some((v) => v.id === id)) throw new Error(`OC_CODEX_MODELS: "${entry}" is listed twice`);
    out.push({ id, model, effort });
  }
  return out;
}

/** wss://host/runner from https://host */
export function runnerSocketUrl(hubUrl: string): string {
  return `${hubUrl.replace(/^http/, "ws")}/runner`;
}
