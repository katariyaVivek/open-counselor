import type { CasePack } from "./pack.js";

/** Kinds of help a seeker can ask a council for. v0 ships three. */
export const MODES = ["advise", "critique", "hammer"] as const;
export type Mode = (typeof MODES)[number];

/**
 * What kind of case it is; decides which details are required.
 * bug: something is broken. decision: choosing a plan or between options.
 * review: an honest look at code, a design or a plan the seeker supplies.
 */
export const CASE_KINDS = ["bug", "decision", "review"] as const;
export type CaseKind = (typeof CASE_KINDS)[number];

/** Everything a council needs to know about the seeker's problem. */
export interface CaseBrief {
  /** Missing on cases recorded before case kinds existed. */
  kind?: CaseKind;
  /** One line: what this case is about. */
  title: string;
  /** The problem or decision in front of the seeker. */
  problem: string;
  /** Relevant background: code excerpts, architecture, requirements. */
  context?: string;
  /** What the seeker already tried, and what happened. */
  attempts?: string;
  /** Hard limits: deadlines, stack, things that cannot change. */
  constraints?: string;
  /** Verbatim observations: error output, failing test output, logs, measurements. */
  evidence?: string;
  /** Code shared with the council. Never stored with the case; only its manifest is. */
  pack?: CasePack;
  /** The specific question the seeker wants answered. */
  question: string;
}

/** An image sent to a counselor along with a message's text. */
export interface ChatImage {
  name: string;
  mimeType: string;
  /** Base64 bytes. */
  data: string;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
  /** Images that go with this message (user messages only). Counselors that can't take images get a note instead. */
  images?: ChatImage[];
}

export interface CounselorReply {
  text: string;
  model: string;
  usage?: { inputTokens?: number; outputTokens?: number };
}

/** A counselor that can answer a council turn. */
export interface Counselor {
  /** Stable id used in records and in `convene({ counselors })`. */
  id: string;
  /** Where it runs and what pays for it, e.g. "workers-ai", "gemini-api". */
  adapter: string;
  model: string;
  /** How long a single answer may take; slow tools (CLIs) need longer. */
  timeoutMs?: number;
  respond(messages: ChatMessage[], signal: AbortSignal): Promise<CounselorReply>;
}

export type TurnKind = "opinion" | "synthesis" | "error";

export interface TurnRecord {
  id: string;
  sessionId: string;
  round: number;
  counselorId: string;
  kind: TurnKind;
  content: string;
  model: string | null;
  usage: CounselorReply["usage"] | null;
  createdAt: string;
}

export type SessionStatus = "running" | "done" | "failed";
