import { DurableObject } from "cloudflare:workers";
import {
  RUNNER_COUNSELOR_ID,
  RUNNER_PROTOCOL_VERSION,
  redact,
  type ChatMessage,
  type CounselorReply,
  type HubToRunner,
  type RunnerCounselorInfo,
  type RunnerToHub,
} from "@open-counselor/core";
import { safeEqual } from "./auth.js";
import type { HubEnv } from "./env.js";

/** How long an unauthenticated socket may stay open. */
const HELLO_TIMEOUT_MS = 10_000;
const MAX_REPLY_CHARS = 60_000;

interface Attachment {
  connectedAt: number;
  runner: string | null;
  counselors: RunnerCounselorInfo[];
}

interface Pending {
  ws: WebSocket;
  resolve: (r: CounselorReply) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface OnlineCounselor extends RunnerCounselorInfo {
  runner: string;
}

/** Dispatch never throws across the RPC boundary; failures come back as values. */
export type DispatchResult = { ok: true; reply: CounselorReply } | { ok: false; error: string };

export interface DispatchRequest {
  counselorId: string;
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

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    }
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ connectedAt: Date.now(), runner: null, counselors: [] } satisfies Attachment);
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
    }
  }

  private async hello(ws: WebSocket, a: Attachment, msg: Extract<RunnerToHub, { type: "hello" }>): Promise<void> {
    if (msg.protocol !== RUNNER_PROTOCOL_VERSION) {
      ws.close(4002, `unsupported protocol ${msg.protocol}; hub speaks ${RUNNER_PROTOCOL_VERSION}`);
      return;
    }
    let runner: string | null = null;
    for (const [token, name] of parseRunnerTokens(this.env.RUNNER_TOKENS)) {
      if ((await safeEqual(String(msg.token ?? ""), token)) && runner === null) runner = name;
    }
    if (!runner) {
      ws.close(4001, "invalid runner token");
      return;
    }
    const counselors = (Array.isArray(msg.counselors) ? msg.counselors : [])
      .filter((c) => RUNNER_COUNSELOR_ID.test(String(c?.id)))
      .slice(0, 10)
      .map((c) => ({ id: String(c.id), model: String(c.model ?? c.id).slice(0, 100) }));
    ws.serializeAttachment({ ...a, runner, counselors } satisfies Attachment);
    this.send(ws, { type: "welcome", runner, accepted: counselors.map((c) => c.id) });
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    this.failPendingFor(ws, `runner disconnected (code ${code})`);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.failPendingFor(ws, "runner connection error");
  }

  private failPendingFor(ws: WebSocket, reason: string) {
    for (const [id, p] of this.pending) {
      if (p.ws !== ws) continue;
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(new Error(reason));
    }
  }

  private send(ws: WebSocket, msg: HubToRunner) {
    ws.send(JSON.stringify(msg));
  }

  private authed(): Array<{ ws: WebSocket; a: Attachment }> {
    return this.ctx
      .getWebSockets()
      .map((ws) => ({ ws, a: ws.deserializeAttachment() as Attachment }))
      .filter((x) => x.a.runner);
  }

  /** Counselors served by currently connected runners. */
  async online(): Promise<OnlineCounselor[]> {
    const seen = new Map<string, OnlineCounselor>();
    for (const { a } of this.authed()) {
      for (const c of a.counselors) if (!seen.has(c.id)) seen.set(c.id, { ...c, runner: a.runner! });
    }
    return [...seen.values()];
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
    let target = this.pickRunner(req.counselorId);
    while (!target && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, Math.min(1000, waitMs)));
      target = this.pickRunner(req.counselorId);
    }
    if (!target) throw new Error(`no runner is online for ${req.counselorId}`);

    const turnId = crypto.randomUUID();
    const ws = target;
    return new Promise<CounselorReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(turnId);
        reject(new Error(`runner did not answer within ${Math.round(req.timeoutMs / 1000)}s`));
      }, req.timeoutMs + 5_000);
      this.pending.set(turnId, { ws, resolve, reject, timer });
      try {
        this.send(ws, { type: "turn", turnId, counselorId: req.counselorId, messages: req.messages, timeoutMs: req.timeoutMs });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(turnId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** The least busy connected runner that serves this counselor. */
  private pickRunner(counselorId: string): WebSocket | null {
    const load = (ws: WebSocket) => [...this.pending.values()].filter((p) => p.ws === ws).length;
    const candidates = this.authed()
      .filter((x) => x.a.counselors.some((c) => c.id === counselorId))
      .map((x) => x.ws)
      .sort((x, y) => load(x) - load(y));
    return candidates[0] ?? null;
  }
}
