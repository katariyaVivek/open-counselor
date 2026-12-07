import type { RunnerHub } from "./runners.js";
import type { CouncilSession } from "./session.js";

/** Bindings from wrangler.jsonc plus secrets set with `wrangler secret put`. */
export interface HubEnv extends Omit<Env, "SESSIONS" | "RUNNERS"> {
  SESSIONS: DurableObjectNamespace<CouncilSession>;
  RUNNERS: DurableObjectNamespace<RunnerHub>;
  /** JSON object: runner token -> runner name. */
  RUNNER_TOKENS?: string;
  /** How long a turn waits for a runner to come online (ms). Default 30000. */
  RUNNER_WAIT_MS?: string;
  /** Optional Google AI Studio key. Adds the `gemini` counselor. */
  GEMINI_API_KEY?: string;
  /** Encrypts API keys saved in the panel (at least 32 characters). */
  KEYS_SECRET?: string;
  /** Owner token for the control panel (at least 32 characters). */
  PANEL_TOKEN?: string;
  /** The source commit, set by `npm run setup` at deploy time; shown at /health. */
  GIT_COMMIT?: string;
}
