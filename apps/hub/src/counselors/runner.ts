import type { Counselor, RunnerCli } from "@open-counselor/core";
import type { HubEnv } from "../env.js";
import type { OnlineRunner } from "../runners.js";

/** Subscription CLIs take a while: an agentic CLI can think for minutes. */
export const RUNNER_TIMEOUT_MS = 280_000;

export function runnerHub(env: HubEnv) {
  return env.RUNNERS.get(env.RUNNERS.idFromName("default"));
}

export interface RunnerCounselorSpec {
  id: string;
  cli: RunnerCli;
  model?: string | null;
  effort?: string | null;
  label: string;
}

/** A counselor whose answers come from a subscription CLI on a connected runner. */
export function runnerCounselor(env: HubEnv, spec: RunnerCounselorSpec): Counselor {
  return {
    id: spec.id,
    adapter: "runner",
    model: spec.label,
    timeoutMs: RUNNER_TIMEOUT_MS,
    async respond(messages, signal) {
      signal.throwIfAborted();
      const result = await runnerHub(env).dispatch({
        cli: spec.cli,
        model: spec.model ?? undefined,
        effort: spec.effort ?? undefined,
        messages,
        timeoutMs: RUNNER_TIMEOUT_MS,
      });
      if (!result.ok) throw new Error(result.error);
      return result.reply;
    },
  };
}

export async function onlineRunners(env: HubEnv): Promise<OnlineRunner[]> {
  if (!env.RUNNERS) return [];
  try {
    return await runnerHub(env).online();
  } catch {
    return [];
  }
}
