import type { ChatMessage, CounselorReply } from "./types.js";

/**
 * Messages between the hub and a runner over one WebSocket. The runner opens
 * the connection (outbound only) and must authenticate with `hello` first.
 */

export const RUNNER_PROTOCOL_VERSION = 1;

/** Counselor ids a runner may advertise: short, lowercase, url-safe. */
export const RUNNER_COUNSELOR_ID = /^[a-z0-9][a-z0-9._-]{0,40}$/;

export interface RunnerCounselorInfo {
  id: string;
  /** Human-readable model/tool name, e.g. "codex-cli 0.174.0". */
  model: string;
}

// Runner -> hub
export interface HelloMessage {
  type: "hello";
  protocol: number;
  token: string;
  /** Runner software version, for the record. */
  version: string;
  counselors: RunnerCounselorInfo[];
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

export interface PingMessage {
  type: "ping";
}

export type RunnerToHub = HelloMessage | ResultMessage | FailureMessage | PingMessage;

// Hub -> runner
export interface WelcomeMessage {
  type: "welcome";
  runner: string;
  accepted: string[];
}

export interface TurnMessage {
  type: "turn";
  turnId: string;
  counselorId: string;
  messages: ChatMessage[];
  /** The runner should give up after this long. */
  timeoutMs: number;
}

export interface PongMessage {
  type: "pong";
}

export type HubToRunner = WelcomeMessage | TurnMessage | PongMessage;

/** Flattens chat messages into one prompt for CLI tools that take plain text. */
export function messagesToPrompt(messages: ChatMessage[]): string {
  return messages
    .map((m) => (m.role === "system" ? `<instructions>\n${m.content}\n</instructions>` : m.role === "assistant" ? `<previous_answer>\n${m.content}\n</previous_answer>` : m.content))
    .join("\n\n");
}
