import type { ChatMessage, CounselorReply } from "./types.js";

/**
 * Messages between the hub and a runner over one WebSocket. The runner opens
 * the connection (outbound only) and must authenticate with `hello` first.
 *
 * Version 2: the runner reports which CLIs it has, whether each is logged in,
 * and which models (and reasoning efforts) each offers. The owner picks
 * counselors in the control panel, and each turn says which CLI, model and
 * effort to use. Logins can be started from the panel (device-code flow).
 */

export const RUNNER_PROTOCOL_VERSION = 2;

/** CLIs a runner can drive. */
export const RUNNER_CLIS = ["codex", "gemini-cli", "antigravity"] as const;
export type RunnerCli = (typeof RUNNER_CLIS)[number];

/** Model and effort names: short and safe to pass as CLI arguments. */
export const MODEL_SLUG = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,80}$/;
export const EFFORT_NAME = /^[a-z][a-z0-9_-]{0,15}$/;

export interface CliModel {
  slug: string;
  /** Display name, e.g. "GPT-6.2-Astra". */
  name: string;
  description?: string;
  /** Supported reasoning efforts, lowest first. Empty if the model has none. */
  efforts: string[];
  defaultEffort?: string;
}

export interface CliInfo {
  cli: RunnerCli;
  version: string;
  /** null when the runner can't tell. */
  loggedIn: boolean | null;
  models: CliModel[];
}

// Runner -> hub
export interface HelloMessage {
  type: "hello";
  protocol: number;
  token: string;
  /** Runner software version, for the record. */
  version: string;
  clis: CliInfo[];
}

/** Sent when a CLI's login or model list changes. */
export interface StatusMessage {
  type: "status";
  clis: CliInfo[];
}

export interface ResultMessage {
  type: "result";
  turnId: string;
  ok: true;
  reply: CounselorReply;
}

export interface FailureMessage {
  type: "result";
  turnId: string;
  ok: false;
  error: string;
}

export type LoginState = "starting" | "pending" | "done" | "failed";

export interface LoginUpdateMessage {
  type: "login_update";
  loginId: string;
  state: LoginState;
  /** Where the owner signs in (device-code flow). */
  url?: string;
  /** The one-time code to enter there. */
  code?: string;
  message?: string;
}

export interface PingMessage {
  type: "ping";
}

export type RunnerToHub = HelloMessage | StatusMessage | ResultMessage | FailureMessage | LoginUpdateMessage | PingMessage;

// Hub -> runner
export interface WelcomeMessage {
  type: "welcome";
  runner: string;
}

export interface TurnMessage {
  type: "turn";
  turnId: string;
  cli: RunnerCli;
  /** Omit for the CLI's default model. */
  model?: string;
  effort?: string;
  messages: ChatMessage[];
  /** The runner should give up after this long. */
  timeoutMs: number;
}

/** Starts a device-code login for a CLI; progress comes back as login_update. */
export interface LoginMessage {
  type: "login";
  loginId: string;
  cli: RunnerCli;
}

/** Asks the runner to re-check logins and model lists and send a status. */
export interface RefreshMessage {
  type: "refresh";
}

export interface PongMessage {
  type: "pong";
}

export type HubToRunner = WelcomeMessage | TurnMessage | LoginMessage | RefreshMessage | PongMessage;

/** Flattens chat messages into one prompt for CLI tools that take plain text. */
export function messagesToPrompt(messages: ChatMessage[]): string {
  return messages
    .map((m) => (m.role === "system" ? `<instructions>\n${m.content}\n</instructions>` : m.role === "assistant" ? `<previous_answer>\n${m.content}\n</previous_answer>` : m.content))
    .join("\n\n");
}

/** Validates and trims a runner's CLI report (the hub never trusts it blindly). */
export function sanitizeClis(input: unknown): CliInfo[] {
  if (!Array.isArray(input)) return [];
  const out: CliInfo[] = [];
  for (const raw of input.slice(0, RUNNER_CLIS.length)) {
    const c = raw as Partial<CliInfo>;
    if (!RUNNER_CLIS.includes(c?.cli as RunnerCli) || out.some((o) => o.cli === c.cli)) continue;
    const models: CliModel[] = [];
    for (const m of Array.isArray(c.models) ? c.models.slice(0, 50) : []) {
      if (!MODEL_SLUG.test(String(m?.slug)) || models.some((x) => x.slug === m.slug)) continue;
      const efforts = (Array.isArray(m.efforts) ? m.efforts : []).map(String).filter((e) => EFFORT_NAME.test(e)).slice(0, 10);
      models.push({
        slug: String(m.slug),
        name: String(m.name ?? m.slug).slice(0, 80),
        description: m.description ? String(m.description).slice(0, 200) : undefined,
        efforts,
        defaultEffort: m.defaultEffort && efforts.includes(String(m.defaultEffort)) ? String(m.defaultEffort) : undefined,
      });
    }
    out.push({
      cli: c.cli as RunnerCli,
      version: String(c.version ?? "").slice(0, 60),
      loggedIn: typeof c.loggedIn === "boolean" ? c.loggedIn : null,
      models,
    });
  }
  return out;
}
