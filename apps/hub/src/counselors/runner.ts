import type { Counselor } from "@open-counselor/core";
import type { HubEnv } from "../env.js";
import type { OnlineCounselor } from "../runners.js";

/** Subscription CLIs take a while: an agentic CLI can think for minutes. */
export const RUNNER_TIMEOUT_MS = 280_000;

export function runnerHub(env: HubEnv) {
  return env.RUNNERS.get(env.RUNNERS.idFromName("default"));
}

/** A counselor whose answers come from a connected runner. */
export function runnerCounselor(env: HubEnv, info: Pick<OnlineCounselor, "id" | "model">): Counselor {
  return {
    id: info.id,
    adapter: "runner",
    model: info.model,
    timeoutMs: RUNNER_TIMEOUT_MS,
    async respond(messages, signal) {
      signal.throwIfAborted();
      const result = await runnerHub(env).dispatch({ counselorId: info.id, messages, timeoutMs: RUNNER_TIMEOUT_MS });
      if (!result.ok) throw new Error(result.error);
      return result.reply;
    },
  };
}

export async function onlineRunnerCounselors(env: HubEnv): Promise<OnlineCounselor[]> {
  if (!env.RUNNERS) return [];
  try {
    return await runnerHub(env).online();
  } catch {
    return [];
  }
}
