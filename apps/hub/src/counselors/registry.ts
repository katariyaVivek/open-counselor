import type { Counselor, RunnerCli } from "@open-counselor/core";
import { getApiCredential, getSeating, listCounselorConfigs, shuffled, type ApiProvider, type CounselorConfig } from "../config-store.js";
import { keysSecretReady } from "../crypto.js";
import type { HubEnv } from "../env.js";
import type { OnlineRunner } from "../runners.js";
import { geminiCounselor } from "./gemini.js";
import { HIDDEN_MOCKS, mockCounselors } from "./mock.js";
import { apiCounselor, PROVIDERS } from "./providers.js";
import { onlineRunners, runnerCounselor } from "./runner.js";
import { workersAiCounselor } from "./workers-ai.js";

export const MAX_COUNCIL = 5;
export const DEFAULT_COUNCIL_SIZE = 3;

/** Everything needed to rebuild a counselor later, e.g. when a session resumes. */
export type CounselorSpec =
  | { kind: "runner"; id: string; cli: RunnerCli; model: string | null; effort: string | null; label: string }
  | { kind: "api"; id: string; provider: ApiProvider; keyId: string | null; model: string; effort: string | null; label: string }
  | { kind: "builtin"; id: string };

export type HubCounselor = Counselor & { spec: CounselorSpec; inDefault: boolean };

export interface CounselorStatus {
  config: CounselorConfig;
  spec: CounselorSpec;
  label: string;
  available: boolean;
  /** Why it can't sit on a council right now. */
  reason?: string;
}

export const CLI_NAMES: Record<RunnerCli, string> = { codex: "ChatGPT (Codex)", "gemini-cli": "Gemini CLI", antigravity: "Antigravity (Google)" };

export function labelFor(c: Pick<CounselorConfig, "modelName" | "effort">): string {
  return `${c.modelName}${c.effort ? ` · ${c.effort}` : ""}`;
}

export function specFromConfig(c: CounselorConfig): CounselorSpec {
  const label = labelFor(c);
  if (c.source === "runner") return { kind: "runner", id: c.id, cli: c.provider as RunnerCli, model: c.model, effort: c.effort, label };
  return { kind: "api", id: c.id, provider: c.provider as ApiProvider, keyId: c.keyId, model: c.model ?? "", effort: c.effort, label };
}

/** Counselors configured through env vars and test mocks (no panel setup needed). */
export function hubCounselors(env: HubEnv): Counselor[] {
  const list: Counselor[] = [];
  if (env.ENABLE_MOCK_COUNSELORS === "true") list.push(...mockCounselors());
  if (env.GEMINI_API_KEY) list.push(geminiCounselor(env.GEMINI_API_KEY, env.GEMINI_MODEL || "gemini-flash-latest"));
  if (env.AI && env.ENABLE_MOCK_COUNSELORS !== "true") {
    for (const model of (env.WORKERS_AI_MODELS || "").split(",").map((m) => m.trim()).filter(Boolean)) {
      list.push(workersAiCounselor(env.AI, model));
    }
  }
  return list;
}

export function counselorFromSpec(env: HubEnv, spec: CounselorSpec): Counselor | undefined {
  if (spec.kind === "builtin") return hubCounselors(env).find((c) => c.id === spec.id);
  if (spec.kind === "runner") return runnerCounselor(env, spec);
  return apiCounselor(spec, {
    ai: env.AI,
    getCredential: async () => (spec.keyId && keysSecretReady(env.KEYS_SECRET) ? getApiCredential(env.DB, env.KEYS_SECRET, spec.keyId) : null),
  });
}

function availability(env: HubEnv, c: CounselorConfig, runners: OnlineRunner[]): string | undefined {
  if (c.source === "runner") {
    const cli = c.provider as RunnerCli;
    const withCli = runners.filter((r) => r.clis.some((x) => x.cli === cli));
    if (!withCli.length) return runners.length ? `No connected server has ${CLI_NAMES[cli] ?? cli}` : "Your server is offline";
    const signedIn = withCli.filter((r) => r.clis.find((x) => x.cli === cli)?.loggedIn !== false);
    if (!signedIn.length) return `${CLI_NAMES[cli] ?? cli} isn't signed in`;
    if (c.model && !c.typed) {
      const lists = signedIn.map((r) => r.clis.find((x) => x.cli === cli)!.models).filter((m) => m.length > 0);
      if (lists.length && !lists.some((m) => m.some((x) => x.slug === c.model))) return "This model is no longer offered";
    }
    return undefined;
  }
  const provider = PROVIDERS[c.provider as ApiProvider];
  if (!provider) return "Unknown provider";
  if (c.provider === "workers-ai") return env.AI ? undefined : "Workers AI isn't available on this hub";
  if (!c.keyId) return "No API key";
  if (!keysSecretReady(env.KEYS_SECRET)) return "The hub's KEYS_SECRET is not set";
  return undefined;
}

/** Every configured counselor with whether it can sit on a council right now. */
export async function counselorStatuses(env: HubEnv, runners?: OnlineRunner[]): Promise<CounselorStatus[]> {
  const configs = await listCounselorConfigs(env.DB).catch(() => [] as CounselorConfig[]);
  const online = runners ?? (configs.some((c) => c.source === "runner") ? await onlineRunners(env) : []);
  return configs.map((config) => {
    const reason = availability(env, config, online);
    return { config, spec: specFromConfig(config), label: labelFor(config), available: !reason, reason };
  });
}

/**
 * Every counselor this hub can call right now: the owner's configured
 * counselors in their order, then env-configured ones. A configured id wins
 * over an env-configured one with the same id.
 */
export async function availableCounselors(env: HubEnv): Promise<HubCounselor[]> {
  const out: HubCounselor[] = [];
  for (const s of await counselorStatuses(env)) {
    if (!s.available) continue;
    const c = counselorFromSpec(env, s.spec);
    if (c) out.push({ ...c, spec: s.spec, inDefault: s.config.inDefault });
  }
  for (const c of hubCounselors(env)) {
    if (!out.some((o) => o.id === c.id)) out.push({ ...c, spec: { kind: "builtin", id: c.id }, inDefault: false });
  }
  return out;
}

export type CouncilChoice = { ok: true; council: HubCounselor[] } | { ok: false; error: string };

/** Picks the council for a case: the requested ids, or the owner's default council. */
export async function chooseCouncil(env: HubEnv, requested?: string[]): Promise<CouncilChoice> {
  const all = await availableCounselors(env);
  if (requested && requested.length > 0) {
    const unique = [...new Set(requested)];
    if (unique.length > MAX_COUNCIL) return { ok: false, error: `A council can have at most ${MAX_COUNCIL} counselors.` };
    const unknown = unique.filter((id) => !all.some((c) => c.id === id));
    if (unknown.length) {
      return {
        ok: false,
        error: `Unknown or unavailable counselors: ${unknown.join(", ")}. Available: ${all.map((c) => c.id).join(", ") || "none"}.`,
      };
    }
    return { ok: true, council: unique.map((id) => all.find((c) => c.id === id)!) };
  }

  const statuses = await counselorStatuses(env);
  const defaults = statuses.filter((s) => s.config.inDefault);
  if (defaults.length) {
    const ready = all.filter((c) => c.inDefault);
    const seated = (await getSeating(env.DB).catch(() => "ordered" as const)) === "shuffled" ? shuffled(ready) : ready;
    const council = seated.slice(0, MAX_COUNCIL);
    if (council.length) return { ok: true, council };
    const why = defaults.map((s) => `${s.config.id}: ${s.reason}`).join("; ");
    return { ok: false, error: `None of the default counselors can answer right now (${why}).` };
  }
  const fallback = all.filter((c) => !HIDDEN_MOCKS.has(c.id)).slice(0, DEFAULT_COUNCIL_SIZE);
  if (fallback.length === 0) return { ok: false, error: "No counselors are set up yet. Add some in the control panel (Council)." };
  return { ok: true, council: fallback };
}

/** Resolves a council member while a session runs (from its saved spec when there is one). */
export async function findCounselor(env: HubEnv, id: string, spec?: CounselorSpec): Promise<Counselor | undefined> {
  if (spec) return counselorFromSpec(env, spec);
  const builtin = hubCounselors(env).find((c) => c.id === id);
  if (builtin) return builtin;
  const status = (await counselorStatuses(env)).find((s) => s.config.id === id);
  return status ? counselorFromSpec(env, status.spec) : undefined;
}
