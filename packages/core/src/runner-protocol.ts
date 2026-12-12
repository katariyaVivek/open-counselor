import { FILE_STATUSES, SHA, type Exhibit, type SnapshotSummary } from "./repo.js";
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

/** Optional abilities a runner announces in hello. "repo": fetches and scans public repositories (runner 0.5.0+). */
export const RUNNER_FEATURES = ["repo"] as const;
export type RunnerFeature = (typeof RUNNER_FEATURES)[number];

/** Model and effort names: short and safe to pass as CLI arguments. */
export const MODEL_SLUG = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,80}$/;
/** API model ids, which never reach a command line: also Workers AI's "@cf/..." form. */
export const API_MODEL_ID = /^@?[A-Za-z0-9][A-Za-z0-9._:/@-]{0,99}$/;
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
  features?: RunnerFeature[];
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

/** A file of a snapshot, redacted, or why it isn't shown. */
export type RepoFile = Exhibit;

/** What a snapshot job returns: the summary, the digest, the text files that can be asked for, and those the digest shows in full. */
export interface SnapshotPayload {
  summary: SnapshotSummary;
  digest: string;
  paths: string[];
  shown: string[];
}

/** Text files a snapshot lists for the committee to ask for. */
export const SNAPSHOT_PATHS = 5_000;

export type RepoResultMessage =
  | { type: "repo_result"; jobId: string; ok: true; snapshot?: SnapshotPayload; files?: RepoFile[] }
  | { type: "repo_result"; jobId: string; ok: false; error: string };

export type RunnerToHub = HelloMessage | StatusMessage | ResultMessage | FailureMessage | LoginUpdateMessage | PingMessage | RepoResultMessage;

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

/**
 * Fetch a public GitHub repository at a ref (or a pinned sha), scan it, keep a
 * redacted copy, and send back its summary and digest.
 */
export interface RepoSnapshotMessage {
  type: "repo_snapshot";
  jobId: string;
  /** owner/name */
  repo: string;
  ref?: string;
  sha?: string;
  /** The owner's concerns, to put matching files first in the digest. */
  focus?: string;
  digestChars: number;
}

/** Send these files of a snapshot, redacted. */
export interface RepoFilesMessage {
  type: "repo_files";
  jobId: string;
  repo: string;
  sha: string;
  paths: string[];
  maxChars: number;
}

export type HubToRunner = WelcomeMessage | TurnMessage | LoginMessage | RefreshMessage | PongMessage | RepoSnapshotMessage | RepoFilesMessage;

const PATH_OK = /^[^\u0000-\u001f]{1,500}$/;

/**
 * Checks a runner's snapshot (the hub never trusts it blindly): a real sha,
 * known statuses, bounded lists and a digest within the size asked for.
 */
export function sanitizeSnapshot(input: unknown, repo: string, digestChars: number): SnapshotPayload | null {
  const v = input as { summary?: Partial<SnapshotSummary>; digest?: unknown; paths?: unknown; shown?: unknown } | null;
  const s = v?.summary;
  if (!s || typeof v.digest !== "string" || v.digest.length > digestChars + 2_000) return null;
  if (s.repo !== repo || typeof s.sha !== "string" || !SHA.test(s.sha)) return null;
  const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? Math.floor(x) : 0);
  const coverage: SnapshotSummary["coverage"] = {};
  for (const k of FILE_STATUSES) if (s.coverage?.[k]) coverage[k] = n(s.coverage[k]);
  const lines = Array.isArray(s.redactions?.lines) ? s.redactions.lines : [];
  const withheld = Array.isArray(s.withheld) ? s.withheld : [];
  const pathList = (x: unknown, max: number) => (Array.isArray(x) ? x.slice(0, max).filter((p): p is string => typeof p === "string" && PATH_OK.test(p)) : []);
  return {
    digest: v.digest,
    paths: pathList(v.paths, SNAPSHOT_PATHS),
    shown: pathList(v.shown, SNAPSHOT_PATHS),
    summary: {
      repo,
      ref: typeof s.ref === "string" ? s.ref.slice(0, 200) : null,
      sha: s.sha,
      redactor: String(s.redactor ?? "").slice(0, 20),
      fetchedAt: String(s.fetchedAt ?? "").slice(0, 30),
      coverage,
      entries: n(s.entries),
      truncated: !!s.truncated,
      redactions: {
        total: n(s.redactions?.total),
        high: n(s.redactions?.high),
        possible: n(s.redactions?.possible),
        lines: lines
          .slice(0, 400)
          .filter((r) => PATH_OK.test(String(r?.path)))
          .map((r) => ({ path: String(r.path), line: n(r.line), kinds: (Array.isArray(r.kinds) ? r.kinds : []).map(String).filter((k) => /^[a-z-]{2,30}$/.test(k)).slice(0, 8) })),
      },
      withheld: withheld
        .slice(0, 400)
        .filter((w) => PATH_OK.test(String(w?.path)))
        .map((w) => ({
          path: String(w.path),
          reason: String(w.reason ?? "withheld").slice(0, 120),
          ...(Array.isArray(w.keys) ? { keys: w.keys.map(String).filter((k) => /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(k)).slice(0, 50) } : {}),
        })),
      digest: { chars: v.digest.length, sha256: String(s.digest?.sha256 ?? "").slice(0, 64), files: n(s.digest?.files) },
    },
  };
}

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
