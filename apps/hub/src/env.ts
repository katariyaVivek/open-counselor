import type { CouncilSession } from "./session.js";

/** Bindings from wrangler.jsonc plus secrets set with `wrangler secret put`. */
export interface HubEnv extends Omit<Env, "SESSIONS"> {
  SESSIONS: DurableObjectNamespace<CouncilSession>;
  /** JSON object: bearer token -> seeker name. */
  SEEKER_TOKENS?: string;
  /** Optional Google AI Studio key. Adds the `gemini` counselor. */
  GEMINI_API_KEY?: string;
}
