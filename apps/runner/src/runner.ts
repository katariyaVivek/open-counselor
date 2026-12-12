import {
  EFFORT_NAME,
  MODEL_SLUG,
  RUNNER_PROTOCOL_VERSION,
  messagesToPrompt,
  type ChatImage,
  type CliInfo,
  type HubToRunner,
  type LoginMessage,
  type RepoFilesMessage,
  type RepoSnapshotMessage,
  type RunnerToHub,
  type TurnMessage,
} from "@open-counselor/core";
import { runAdapter, type Adapter } from "./adapters.js";
import type { CliDriver } from "./clis.js";
import { defaultCacheDir, snapshotFiles, snapshotWithDigest, type RepoStore } from "./repo.js";
import { loadSecrets, scrub } from "./secrets.js";

export const RUNNER_VERSION = "0.5.2";
/** Re-check logins and model lists this often, and report changes. */
const REFRESH_MS = 10 * 60_000;
const PING_MS = 25_000;
const MAX_BACKOFF_MS = 60_000;
/** Give up on a connection attempt that hasn't been welcomed by then. */
const CONNECT_TIMEOUT_MS = 15_000;
/** Treat the connection as dead if the hub has been silent this long (pongs arrive every PING_MS). */
const SILENCE_TIMEOUT_MS = 70_000;
const WATCHDOG_MS = 5_000;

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
  private clis: CliInfo[] = [];
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private refreshing: Promise<void> | null = null;
  private loginsRunning = new Set<string>();
  /** Repository jobs run one at a time, beside turns. */
  private repoChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly opts: {
      socketUrl: string;
      token: string;
      drivers: CliDriver[];
      maxConcurrency: number;
      log?: Log;
      /** Where repository snapshots are cached; fetchImpl is for tests. */
      repo?: RepoStore;
      /** Overridable for tests. */
      run?: (adapter: Adapter, prompt: string, timeoutMs: number, images?: ChatImage[]) => Promise<string>;
    },
  ) {}

  private log(msg: string) {
    (this.opts.log ?? ((m) => console.log(`${new Date().toISOString()} ${m}`)))(msg);
  }

  /** Checks every CLI once; call before start() so the first hello is complete. */
  async refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      const results = await Promise.all(this.opts.drivers.map((d) => d.inspect().catch(() => null)));
      const clis = results.filter((c): c is CliInfo => c !== null);
      const changed = JSON.stringify(clis) !== JSON.stringify(this.clis);
      this.clis = clis;
      if (changed && this.welcomed) this.send({ type: "status", clis });
    })().finally(() => (this.refreshing = null));
    return this.refreshing;
  }

  /** What the runner currently reports, for logs and tests. */
  get report(): CliInfo[] {
    return this.clis;
  }

  start() {
    this.stopped = false;
    this.refreshTimer = setInterval(() => void this.refresh(), REFRESH_MS);
    // The watchdog also keeps the process alive: Node's WebSocket doesn't
    // always emit "close" when a connection attempt fails.
    this.watchdog = setInterval(() => this.check(), WATCHDOG_MS);
    this.connect();
  }

  stop() {
    this.stopped = true;
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.watchdog) clearInterval(this.watchdog);
    if (this.refreshTimer) clearInterval(this.refreshTimer);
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
        clis: this.clis,
        features: ["repo"],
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
        const summary = this.clis
          .map((c) => `${c.cli} (${c.loggedIn === false ? "not logged in" : `${c.models.length} models`})`)
          .join(", ");
        this.log(`connected as "${msg.runner}", offering: ${summary || "nothing"}`);
      } else if (msg.type === "turn") {
        this.queue.push(msg);
        this.drain();
      } else if (msg.type === "login") {
        void this.login(msg);
      } else if (msg.type === "refresh") {
        void this.refresh();
      } else if (msg.type === "repo_snapshot" || msg.type === "repo_files") {
        this.repoChain = this.repoChain.then(() => this.repoJob(msg));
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

  private async login(msg: LoginMessage) {
    const driver = this.opts.drivers.find((d) => d.cli === msg.cli);
    const update = (u: { state: "starting" | "pending" | "done" | "failed"; url?: string; code?: string; message?: string }) =>
      this.send({ type: "login_update", loginId: msg.loginId, ...u });
    if (!driver?.login) {
      update({ state: "failed", message: `${msg.cli} can't be signed in to from the panel on this runner.` });
      return;
    }
    if (this.loginsRunning.has(msg.cli)) {
      update({ state: "failed", message: `A ${msg.cli} sign-in is already in progress on this runner.` });
      return;
    }
    this.loginsRunning.add(msg.cli);
    this.log(`${msg.cli}: sign-in requested from the panel`);
    update({ state: "starting" });
    let failed = false;
    try {
      await driver.login((u) => {
        if (u.state === "done") this.log(`${msg.cli}: signed in`);
        if (u.state === "failed") {
          failed = true;
          this.log(`${msg.cli}: sign-in failed: ${u.message ?? ""}`);
        }
        // Report "done" only after the new login and models are known to the hub.
        if (u.state !== "done") update(u);
      });
      await this.refresh();
      if (this.clis.find((c) => c.cli === msg.cli)?.loggedIn) {
        this.send({ type: "status", clis: this.clis });
        update({ state: "done" });
      } else if (!failed) {
        update({ state: "failed", message: `${msg.cli} still reports it is not logged in.` });
      }
    } finally {
      this.loginsRunning.delete(msg.cli);
    }
  }

  private async handle(turn: TurnMessage) {
    const driver = this.opts.drivers.find((d) => d.cli === turn.cli);
    const info = this.clis.find((c) => c.cli === turn.cli);
    const started = Date.now();
    const secrets = await loadSecrets([this.opts.token]);
    const label = `${turn.model ?? "default model"}${turn.effort ? ` · ${turn.effort}` : ""}`;
    try {
      if (!driver || !info) throw new Error(`this runner does not have ${turn.cli}`);
      if (info.loggedIn === false) throw new Error(`${turn.cli} is not logged in on this runner; sign in from the panel (Connections)`);
      if (turn.model !== undefined && !MODEL_SLUG.test(turn.model)) throw new Error("invalid model name");
      if (turn.effort !== undefined && !EFFORT_NAME.test(turn.effort)) throw new Error("invalid reasoning effort");
      this.log(`turn ${turn.turnId.slice(0, 8)} -> ${turn.cli} ${label}`);
      const run = this.opts.run ?? runAdapter;
      const images = turn.messages.flatMap((m) => m.images ?? []);
      if (images.length) this.log(`turn ${turn.turnId.slice(0, 8)}: ${images.length} image(s) attached`);
      const text = await run(driver.adapter(turn.model, turn.effort), messagesToPrompt(turn.messages), turn.timeoutMs, images);
      this.send({ type: "result", turnId: turn.turnId, ok: true, reply: { text: scrub(text, secrets), model: `${label} (${info.version})` } });
      this.log(`turn ${turn.turnId.slice(0, 8)} answered in ${Math.round((Date.now() - started) / 1000)}s`);
    } catch (err) {
      const error = scrub(err instanceof Error ? err.message : String(err), secrets);
      this.send({ type: "result", turnId: turn.turnId, ok: false, error });
      this.log(`turn ${turn.turnId.slice(0, 8)} failed: ${error.split("\n")[0]}`);
    }
  }

  private async repoJob(msg: RepoSnapshotMessage | RepoFilesMessage) {
    const store = this.opts.repo ?? { root: defaultCacheDir() };
    const log = (m: string) => this.log(`repo ${msg.jobId.slice(0, 8)}: ${m}`);
    const secrets = await loadSecrets([this.opts.token]);
    try {
      if (msg.type === "repo_snapshot") {
        log(`snapshot of ${msg.repo}${msg.sha ? `@${msg.sha.slice(0, 12)}` : msg.ref ? ` (${msg.ref})` : ""}`);
        const snapshot = await snapshotWithDigest(store, { repo: msg.repo, ref: msg.ref, sha: msg.sha, focus: msg.focus, digestChars: msg.digestChars }, log);
        this.send({ type: "repo_result", jobId: msg.jobId, ok: true, snapshot: { ...snapshot, digest: scrub(snapshot.digest, secrets) } });
      } else {
        log(`${msg.paths.length} file(s) of ${msg.repo}@${msg.sha.slice(0, 12)}`);
        const files = await snapshotFiles(store, { repo: msg.repo, sha: msg.sha, paths: msg.paths, maxChars: msg.maxChars }, log);
        this.send({ type: "repo_result", jobId: msg.jobId, ok: true, files: files.map((f) => (f.text === undefined ? f : { ...f, text: scrub(f.text, secrets) })) });
      }
    } catch (err) {
      const error = scrub(err instanceof Error ? err.message : String(err), secrets).slice(0, 1000);
      log(`failed: ${error}`);
      this.send({ type: "repo_result", jobId: msg.jobId, ok: false, error });
    }
  }
}
