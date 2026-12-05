import {
  RUNNER_PROTOCOL_VERSION,
  messagesToPrompt,
  type HubToRunner,
  type RunnerCounselorInfo,
  type RunnerToHub,
  type TurnMessage,
} from "@open-counselor/core";
import { runAdapter, type Adapter } from "./adapters.js";
import { loadSecrets, scrub } from "./secrets.js";

export const RUNNER_VERSION = "0.1.0";
const PING_MS = 25_000;
const MAX_BACKOFF_MS = 60_000;
/** Give up on a connection attempt that hasn't been welcomed by then. */
const CONNECT_TIMEOUT_MS = 15_000;
/** Treat the connection as dead if the hub has been silent this long (pongs arrive every PING_MS). */
const SILENCE_TIMEOUT_MS = 70_000;
const WATCHDOG_MS = 5_000;

export interface ReadyAdapter {
  adapter: Adapter;
  info: RunnerCounselorInfo;
}

type Log = (msg: string) => void;

/**
 * Keeps one outbound WebSocket to the hub open, reconnecting with backoff, and
 * answers turns with a bounded number of CLI processes at a time.
 */
export class Runner {
  private ws: WebSocket | null = null;
  private stopped = false;
  private backoff = 1000;
  private active = 0;
  private queue: TurnMessage[] = [];
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  /** Bumped on every connection attempt; events from older sockets are ignored. */
  private generation = 0;
  private welcomed = false;
  private attemptStarted = 0;
  private lastHeard = 0;
  private reconnectAt: number | null = null;

  constructor(
    private readonly opts: {
      socketUrl: string;
      token: string;
      adapters: ReadyAdapter[];
      maxConcurrency: number;
      log?: Log;
      /** Overridable for tests. */
      run?: (adapter: Adapter, prompt: string, timeoutMs: number) => Promise<string>;
    },
  ) {}

  private log(msg: string) {
    (this.opts.log ?? ((m) => console.log(`${new Date().toISOString()} ${m}`)))(msg);
  }

  start() {
    this.stopped = false;
    // The watchdog also keeps the process alive: Node's WebSocket doesn't
    // always emit "close" when a connection attempt fails.
    this.watchdog = setInterval(() => this.check(), WATCHDOG_MS);
    this.connect();
  }

  stop() {
    this.stopped = true;
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.watchdog) clearInterval(this.watchdog);
    this.ws?.close(1000, "runner stopping");
  }

  private check() {
    if (this.stopped) return;
    const now = Date.now();
    if (this.ws && !this.welcomed && now - this.attemptStarted > CONNECT_TIMEOUT_MS) {
      this.drop("connection attempt timed out");
    } else if (this.ws && this.welcomed && now - this.lastHeard > SILENCE_TIMEOUT_MS) {
      this.drop("hub went silent");
    } else if (!this.ws && this.reconnectAt !== null && now >= this.reconnectAt) {
      this.connect();
    }
  }

  /** Abandons the current socket and schedules a reconnect with backoff. */
  private drop(reason: string, delay = this.backoff) {
    if (this.pingTimer) clearInterval(this.pingTimer);
    const ws = this.ws;
    this.ws = null;
    this.generation++;
    this.welcomed = false;
    try {
      ws?.close(4000, reason.slice(0, 100));
    } catch {
      // already closed
    }
    this.log(`${reason}; retrying in ${Math.round(delay / 1000)}s`);
    this.reconnectAt = Date.now() + delay;
    this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS);
  }

  private connect() {
    if (this.stopped) return;
    this.reconnectAt = null;
    const gen = ++this.generation;
    this.welcomed = false;
    this.attemptStarted = Date.now();
    this.log(`connecting to ${this.opts.socketUrl}`);
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.opts.socketUrl);
    } catch (err) {
      this.ws = null;
      this.drop(`could not open socket: ${err instanceof Error ? err.message : err}`);
      return;
    }
    this.ws = ws;
    const current = () => gen === this.generation;

    ws.addEventListener("open", () => {
      if (!current()) return;
      const hello: RunnerToHub = {
        type: "hello",
        protocol: RUNNER_PROTOCOL_VERSION,
        token: this.opts.token,
        version: RUNNER_VERSION,
        counselors: this.opts.adapters.map((a) => a.info),
      };
      ws.send(JSON.stringify(hello));
      this.pingTimer = setInterval(() => this.send({ type: "ping" }), PING_MS);
    });

    ws.addEventListener("message", (event) => {
      if (!current()) return;
      this.lastHeard = Date.now();
      let msg: HubToRunner;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (msg.type === "welcome") {
        this.welcomed = true;
        this.backoff = 1000;
        this.log(`connected as "${msg.runner}", serving: ${msg.accepted.join(", ") || "nothing"}`);
      } else if (msg.type === "turn") {
        this.queue.push(msg);
        this.drain();
      }
    });

    ws.addEventListener("close", (event) => {
      if (!current()) return;
      if (event.code === 4001 || event.code === 4002) {
        // Bad token or protocol: retrying won't help soon, so retry slowly in case the hub is fixed.
        this.backoff = MAX_BACKOFF_MS;
        this.drop(`hub refused this runner: ${event.code} ${event.reason}`);
      } else {
        this.drop(`disconnected (${event.code}${event.reason ? ` ${event.reason}` : ""})`);
      }
    });

    ws.addEventListener("error", () => {
      if (!current()) return;
      // Usually followed by "close"; if not, the watchdog's connect timeout recovers.
    });
  }

  private send(msg: RunnerToHub) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private drain() {
    while (this.active < this.opts.maxConcurrency && this.queue.length) {
      const turn = this.queue.shift()!;
      this.active++;
      void this.handle(turn).finally(() => {
        this.active--;
        this.drain();
      });
    }
  }

  private async handle(turn: TurnMessage) {
    const ready = this.opts.adapters.find((a) => a.info.id === turn.counselorId);
    const started = Date.now();
    const secrets = await loadSecrets([this.opts.token]);
    try {
      if (!ready) throw new Error(`this runner does not serve ${turn.counselorId}`);
      this.log(`turn ${turn.turnId.slice(0, 8)} -> ${turn.counselorId}`);
      const run = this.opts.run ?? runAdapter;
      const text = await run(ready.adapter, messagesToPrompt(turn.messages), turn.timeoutMs);
      this.send({ type: "result", turnId: turn.turnId, ok: true, reply: { text: scrub(text, secrets), model: ready.info.model } });
      this.log(`turn ${turn.turnId.slice(0, 8)} answered in ${Math.round((Date.now() - started) / 1000)}s`);
    } catch (err) {
      const error = scrub(err instanceof Error ? err.message : String(err), secrets);
      this.send({ type: "result", turnId: turn.turnId, ok: false, error });
      this.log(`turn ${turn.turnId.slice(0, 8)} failed: ${error.split("\n")[0]}`);
    }
  }
}
