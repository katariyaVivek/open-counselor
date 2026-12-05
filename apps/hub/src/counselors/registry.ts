import type { Counselor } from "@open-counselor/core";
import type { HubEnv } from "../env.js";
import { geminiCounselor } from "./gemini.js";
import { HIDDEN_MOCKS, mockCounselors } from "./mock.js";
import { workersAiCounselor } from "./workers-ai.js";

export const MAX_COUNCIL = 5;
export const DEFAULT_COUNCIL_SIZE = 3;

/** Every counselor this hub can call right now, given its bindings and secrets. */
export function availableCounselors(env: HubEnv): Counselor[] {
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

export type CouncilChoice = { ok: true; council: Counselor[] } | { ok: false; error: string };

/** Picks the council for a case: the requested ids, or a default mix. */
export function chooseCouncil(env: HubEnv, requested?: string[]): CouncilChoice {
  const all = availableCounselors(env);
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

export function findCounselor(env: HubEnv, id: string): Counselor | undefined {
  return availableCounselors(env).find((c) => c.id === id);
}
