import type { Counselor } from "@open-counselor/core";
import type { HubEnv } from "../env.js";
import { geminiCounselor } from "./gemini.js";
import { HIDDEN_MOCKS, mockCounselors } from "./mock.js";
import { onlineRunnerCounselors, runnerCounselor } from "./runner.js";
import { workersAiCounselor } from "./workers-ai.js";

export const MAX_COUNCIL = 5;
export const DEFAULT_COUNCIL_SIZE = 3;

/** Counselors that run inside the hub itself (no runner needed). */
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

/**
 * Every counselor this hub can call right now, in preference order: runner
 * counselors (the owner's subscriptions) first, then hub counselors. A hub
 * counselor id wins over a runner advertising the same id.
 */
export async function availableCounselors(env: HubEnv): Promise<Counselor[]> {
  const hub = hubCounselors(env);
  const hubIds = new Set(hub.map((c) => c.id));
  const runners = (await onlineRunnerCounselors(env)).filter((c) => !hubIds.has(c.id)).map((c) => runnerCounselor(env, c));
  return [...runners, ...hub];
}

export type CouncilChoice = { ok: true; council: Counselor[] } | { ok: false; error: string };

/** Picks the council for a case: the requested ids, or a default mix. */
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
  const defaults = all.filter((c) => !HIDDEN_MOCKS.has(c.id)).slice(0, DEFAULT_COUNCIL_SIZE);
  if (defaults.length === 0) return { ok: false, error: "No counselors are available on this hub." };
  return { ok: true, council: defaults };
}

/**
 * Resolves a counselor id during a session. Runner counselors resolve even if
 * their runner just dropped: dispatch waits briefly for it to come back and
 * otherwise records a clear error.
 */
export async function findCounselor(env: HubEnv, id: string, model?: string | null): Promise<Counselor | undefined> {
  const hub = hubCounselors(env).find((c) => c.id === id);
  if (hub) return hub;
  const online = (await onlineRunnerCounselors(env)).find((c) => c.id === id);
  if (online) return runnerCounselor(env, online);
  return model !== undefined ? runnerCounselor(env, { id, model: model ?? id }) : undefined;
}
