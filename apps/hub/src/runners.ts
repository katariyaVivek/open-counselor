import { DurableObject } from "cloudflare:workers";
import {
  EFFORT_NAME,
  MODEL_SLUG,
  RUNNER_CLIS,
  RUNNER_PROTOCOL_VERSION,
  redact,
  sanitizeClis,
  sanitizeSnapshot,
  SNAPSHOT_LIMITS,
  type RepoFile,
  type RunnerFeature,
  type SnapshotPayload,
  type ChatMessage,
  type CliInfo,
  type CounselorReply,
  type HubToRunner,
  type LoginState,
  type RunnerCli,
  type RunnerToHub,
} from "@open-counselor/core";
import { safeEqual } from "./auth.js";
import { runnerNameForToken } from "./config-store.js";
import type { HubEnv } from "./env.js";

/** How long an unauthenticated socket may stay open. */
const HELLO_TIMEOUT_MS = 10_000;
const MAX_REPLY_CHARS = 60_000;
/** Panel sign-ins are forgotten after this long. */
const LOGIN_TTL_MS = 30 * 60_000;

/** Sign-in pages a runner may send the owner to, per CLI. */
const LOGIN_HOSTS: Record<RunnerCli, RegExp> = {
  codex: /(^|\.)(openai\.com|chatgpt\.com)$/,
  "gemini-cli": /(^|\.)google\.com$/,
  antigravity: /(^|\.)google\.com$/,
};

interface Attachment {
  connectedAt: number;
  runner: string | null;
  version?: string;
  clis: CliInfo[];
  features?: RunnerFeature[];
}

export interface LoginRecord {
  loginId: string;
  runner: string;
  cli: RunnerCli;
  state: LoginState;
  url?: string;
  code?: string;
  message?: string;
  createdAt: number;
}

export interface OnlineRunner {
  runner: string;
  version: string;
  connectedAt: number;
  clis: CliInfo[];
  features: RunnerFeature[];
}

interface Pending {
  ws: WebSocket;
  resolve: (r: CounselorReply) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Dispatch never throws across the RPC boundary; failures come back as values. */
export type DispatchResult = { ok: true; reply: CounselorReply } | { ok: false; error: string };

interface PendingJob {
  ws: WebSocket;
  resolve: (r: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** A repository job for a runner (see runner-protocol's repo_snapshot and repo_files). */
export type RepoJob =
  | { kind: "snapshot"; repo: string; ref?: string; sha?: string; focus?: string; digestChars: number }
  | { kind: "files"; repo: string; sha: string; paths: string[]; maxChars: number };

export type RepoJobResult =
  | { ok: true; snapshot?: SnapshotPayload; files?: RepoFile[] }
  | { ok: false; error: string };

/** Downloading and scanning a large repository takes a while. */
const SNAPSHOT_TIMEOUT_MS = 5 * 60_000;
const FILES_TIMEOUT_MS = 2 * 60_000;

export interface DispatchRequest {
  cli: RunnerCli;
  model?: string;
  effort?: string;
  messages: ChatMessage[];
  timeoutMs: number;
}

export function parseRunnerTokens(raw: string | undefined): Array<[string, string]> {
  if (!raw) return [];
  try {
    return Object.entries(JSON.parse(raw) as Record<string, unknown>).filter(
      (e): e is [string, string] => typeof e[1] === "string" && e[0].length >= 16,
    );
  } catch {
    return [];
  }
}

/**
 * The one place runners connect to. Runners open a WebSocket (outbound from
 * their side), authenticate with `hello`, and receive turns. Uses WebSocket
 * hibernation, so idle connections cost nothing.
 */
export class RunnerHub extends DurableObject<HubEnv> {
  private pending = new Map<string, Pending>();
  private jobs = new Map<string, PendingJob>();

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    }
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ connectedAt: Date.now(), runner: null, clis: [] } satisfies Attachment);
    await this.ctx.storage.setAlarm(Date.now() + HELLO_TIMEOUT_MS + 1000);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Closes sockets that never authenticated. */
  async alarm(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as Attachment;
      if (!a.runner && Date.now() - a.connectedAt > HELLO_TIMEOUT_MS) ws.close(4001, "authentication timeout");
    }
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    let msg: RunnerToHub;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    } catch {
      ws.close(4000, "invalid message");
      return;
    }
    const a = ws.deserializeAttachment() as Attachment;

    if (!a.runner) {
      if (msg.type !== "hello") {
        ws.close(4001, "authenticate first");
        return;
      }
      await this.hello(ws, a, msg);
      return;
    }

    if (msg.type === "ping") {
      this.send(ws, { type: "pong" });
    } else if (msg.type === "status") {
      ws.serializeAttachment({ ...a, clis: sanitizeClis(msg.clis) } satisfies Attachment);
    } else if (msg.type === "login_update") {
      await this.loginUpdate(a.runner, msg);
    } else if (msg.type === "result") {
      const p = this.pending.get(msg.turnId);
      if (!p || p.ws !== ws) return; // late or unknown result
      this.pending.delete(msg.turnId);
      clearTimeout(p.timer);
      if (msg.ok) {
        const text = String(msg.reply?.text ?? "").slice(0, MAX_REPLY_CHARS);
        if (!text.trim()) p.reject(new Error("runner returned an empty answer"));
        else p.resolve({ text, model: String(msg.reply.model ?? "unknown"), usage: msg.reply.usage });
      } else {
        p.reject(new Error(`runner: ${redact(String(msg.error)).text.slice(0, 1000)}`));
      }
    } else if (msg.type === "repo_result") {
      const j = this.jobs.get(String(msg.jobId));
      if (!j || j.ws !== ws) return;
      this.jobs.delete(String(msg.jobId));
      clearTimeout(j.timer);
      if (msg.ok) j.resolve(msg);
      else j.reject(new Error(redact(String(msg.error)).text.slice(0, 1000)));
    }
  }

  private async hello(ws: WebSocket, a: Attachment, msg: Extract<RunnerToHub, { type: "hello" }>): Promise<void> {
    if (msg.protocol !== RUNNER_PROTOCOL_VERSION) {
      ws.close(4002, `unsupported protocol ${msg.protocol}; hub speaks ${RUNNER_PROTOCOL_VERSION}`);
      return;
    }
    const token = String(msg.token ?? "");
    let runner: string | null = null;
    for (const [envToken, name] of parseRunnerTokens(this.env.RUNNER_TOKENS)) {
      if ((await safeEqual(token, envToken)) && runner === null) runner = name;
    }
    runner ??= await runnerNameForToken(this.env.DB, token).catch(() => null);
    if (!runner) {
      ws.close(4001, "invalid runner token");
      return;
    }
    // One connection per runner name: a reconnect replaces the stale socket.
    for (const other of this.authed()) if (other.a.runner === runner && other.ws !== ws) other.ws.close(4003, "replaced by a newer connection");
    const clis = sanitizeClis(msg.clis);
    const features = (Array.isArray(msg.features) ? msg.features : []).filter((f): f is RunnerFeature => f === "repo");
    ws.serializeAttachment({ ...a, runner, version: String(msg.version ?? "").slice(0, 20), clis, features } satisfies Attachment);
    this.send(ws, { type: "welcome", runner });
  }

  private async loginUpdate(runner: string | null, msg: Extract<RunnerToHub, { type: "login_update" }>): Promise<void> {
    const key = `login:${String(msg.loginId)}`;
    const rec = await this.ctx.storage.get<LoginRecord>(key);
    if (!rec || rec.runner !== runner) return;
    const next: LoginRecord = { ...rec, state: ["starting", "pending", "done", "failed"].includes(msg.state) ? msg.state : "failed" };
    if (msg.state === "pending") {
      let url: URL | null = null;
      try {
        url = new URL(String(msg.url));
      } catch {
        url = null;
      }
      const code = String(msg.code ?? "");
      if (!url || url.protocol !== "https:" || !LOGIN_HOSTS[rec.cli].test(url.hostname) || !/^[A-Z0-9-]{4,16}$/.test(code)) {
        next.state = "failed";
        next.message = "The runner sent an unexpected sign-in link, so it isn't shown.";
      } else {
        next.url = url.toString();
        next.code = code;
      }
    }
    if (msg.message) next.message = redact(String(msg.message)).text.slice(0, 300);
    await this.ctx.storage.put(key, next);
  }

  /** Starts a sign-in for `cli` on the named runner; poll loginState for the link and code. */
  async startLogin(runner: string, cli: RunnerCli): Promise<{ ok: true; loginId: string } | { ok: false; error: string }> {
    if (!RUNNER_CLIS.includes(cli)) return { ok: false, error: "unknown CLI" };
    const target = this.authed().find((x) => x.a.runner === runner);
    if (!target) return { ok: false, error: `${runner} is not connected right now.` };
    if (!target.a.clis.some((c) => c.cli === cli)) return { ok: false, error: `${cli} is not installed on ${runner}.` };
    const loginId = crypto.randomUUID();
    await this.ctx.storage.put(`login:${loginId}`, { loginId, runner, cli, state: "starting", createdAt: Date.now() } satisfies LoginRecord);
    this.send(target.ws, { type: "login", loginId, cli });
    return { ok: true, loginId };
  }

  async loginState(loginId: string): Promise<LoginRecord | null> {
    const rec = await this.ctx.storage.get<LoginRecord>(`login:${loginId}`);
    if (!rec) return null;
    if (Date.now() - rec.createdAt > LOGIN_TTL_MS) {
      await this.ctx.storage.delete(`login:${loginId}`);
      return null;
    }
    return rec;
  }

  /** Asks every connected runner to re-check logins and models. */
  async refreshAll(): Promise<void> {
    for (const { ws } of this.authed()) this.send(ws, { type: "refresh" });
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    this.failPendingFor(ws, `runner disconnected (code ${code})`);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.failPendingFor(ws, "runner connection error");
  }

  private failPendingFor(ws: WebSocket, reason: string) {
    for (const map of [this.pending, this.jobs] as Array<Map<string, { ws: WebSocket; timer: ReturnType<typeof setTimeout>; reject: (e: Error) => void }>>) {
      for (const [id, p] of map) {
        if (p.ws !== ws) continue;
        clearTimeout(p.timer);
        map.delete(id);
        p.reject(new Error(reason));
      }
    }
  }

  private send(ws: WebSocket, msg: HubToRunner) {
    ws.send(JSON.stringify(msg));
  }

  private authed(): Array<{ ws: WebSocket; a: Attachment }> {
    const out: Array<{ ws: WebSocket; a: Attachment }> = [];
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as Attachment | null;
      if (!a?.runner) continue;
      if (!Array.isArray(a.clis)) {
        // A connection made under an older protocol survived a deploy.
        try {
          ws.close(4002, `hub updated to protocol ${RUNNER_PROTOCOL_VERSION}; update the runner`);
        } catch {
          // already closing
        }
        continue;
      }
      out.push({ ws, a });
    }
    return out;
  }

  /** Connected runners and what each offers. */
  async online(): Promise<OnlineRunner[]> {
    return this.authed().map(({ a }) => ({ runner: a.runner!, version: a.version ?? "", connectedAt: a.connectedAt, clis: a.clis, features: a.features ?? [] }));
  }

  /**
   * Runs a repository job on a runner that can (the least busy one), and
   * checks what comes back. Never throws across the RPC boundary.
   */
  async repoJob(job: RepoJob): Promise<RepoJobResult> {
    try {
      const target = this.authed()
        .filter((x) => x.a.features?.includes("repo"))
        .sort((x, y) => this.busy(x.ws) - this.busy(y.ws))[0];
      if (!target) return { ok: false, error: "no runner that can read repositories is online (update the runner to 0.5.0 or later)" };
      const jobId = crypto.randomUUID();
      const timeoutMs = job.kind === "snapshot" ? SNAPSHOT_TIMEOUT_MS : FILES_TIMEOUT_MS;
      const raw = await new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.jobs.delete(jobId);
          reject(new Error(`the runner didn't finish reading the repository within ${Math.round(timeoutMs / 60_000)} minutes`));
        }, timeoutMs);
        this.jobs.set(jobId, { ws: target.ws, resolve, reject, timer });
        try {
          if (job.kind === "snapshot") this.send(target.ws, { type: "repo_snapshot", jobId, repo: job.repo, ref: job.ref, sha: job.sha, focus: job.focus, digestChars: job.digestChars });
          else this.send(target.ws, { type: "repo_files", jobId, repo: job.repo, sha: job.sha, paths: job.paths, maxChars: job.maxChars });
        } catch (err) {
          clearTimeout(timer);
          this.jobs.delete(jobId);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
      const r = raw as { snapshot?: unknown; files?: unknown };
      if (job.kind === "snapshot") {
        const snapshot = sanitizeSnapshot(r.snapshot, job.repo, job.digestChars);
        if (!snapshot) return { ok: false, error: "the runner sent a snapshot the hub couldn't read" };
        if (job.sha && snapshot.summary.sha !== job.sha) return { ok: false, error: "the runner sent a different commit than the one pinned" };
        return { ok: true, snapshot };
      }
      return { ok: true, files: sanitizeFiles(r.files, job.paths, job.maxChars) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private busy(ws: WebSocket): number {
    return [...this.pending.values(), ...this.jobs.values()].filter((p) => p.ws === ws).length;
  }

  /** Sends a turn to a runner serving `counselorId` and waits for its answer. */
  async dispatch(req: DispatchRequest): Promise<DispatchResult> {
    try {
      return { ok: true, reply: await this.dispatchOrThrow(req) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async dispatchOrThrow(req: DispatchRequest): Promise<CounselorReply> {
    const waitMs = Number(this.env.RUNNER_WAIT_MS ?? 30_000);
    const deadline = Date.now() + waitMs;
    if (req.model !== undefined && !MODEL_SLUG.test(req.model)) throw new Error("invalid model name");
    if (req.effort !== undefined && !EFFORT_NAME.test(req.effort)) throw new Error("invalid reasoning effort");
    let target = this.pickRunner(req.cli);
    while (!target && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, Math.min(1000, waitMs)));
      target = this.pickRunner(req.cli);
    }
    if (!target) throw new Error(`no runner with ${req.cli} signed in is online`);

    const turnId = crypto.randomUUID();
    const ws = target;
    return new Promise<CounselorReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(turnId);
        reject(new Error(`runner did not answer within ${Math.round(req.timeoutMs / 1000)}s`));
      }, req.timeoutMs + 5_000);
      this.pending.set(turnId, { ws, resolve, reject, timer });
      try {
        this.send(ws, { type: "turn", turnId, cli: req.cli, model: req.model, effort: req.effort, messages: req.messages, timeoutMs: req.timeoutMs });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(turnId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** The least busy connected runner with this CLI signed in. */
  private pickRunner(cli: RunnerCli): WebSocket | null {
    const load = (ws: WebSocket) => [...this.pending.values()].filter((p) => p.ws === ws).length;
    const candidates = this.authed()
      .filter((x) => x.a.clis.some((c) => c.cli === cli && c.loggedIn !== false))
      .map((x) => x.ws)
      .sort((x, y) => load(x) - load(y));
    return candidates[0] ?? null;
  }
}

/** Only the files asked for, within the size asked for. */
function sanitizeFiles(input: unknown, asked: string[], maxChars: number): RepoFile[] {
  const want = new Set(asked);
  const out: RepoFile[] = [];
  let used = 0;
  for (const f of Array.isArray(input) ? input.slice(0, SNAPSHOT_LIMITS.exhibitFiles) : []) {
    const o = (f ?? {}) as Record<string, unknown>;
    const path = typeof o.path === "string" ? o.path : "";
    if (!want.has(path) || out.some((x) => x.path === path)) continue;
    if (typeof o.text === "string" && used + o.text.length <= maxChars) {
      used += o.text.length;
      const omitted = typeof o.omittedLines === "number" && Number.isInteger(o.omittedLines) && o.omittedLines > 0 ? Math.min(o.omittedLines, 10_000_000) : 0;
      out.push({ path, text: o.text, ...(omitted ? { omittedLines: omitted } : {}) });
    } else {
      out.push({ path, withheld: typeof o.withheld === "string" ? o.withheld.slice(0, 200) : "not sent" });
    }
  }
  return out;
}
