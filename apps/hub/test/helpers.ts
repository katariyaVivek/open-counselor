import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { CliInfo, HubToRunner, LoginMessage, RepoFilesMessage, RepoSnapshotMessage, TurnMessage } from "@open-counselor/core";
import { exports } from "cloudflare:workers";
import { expect } from "vitest";
import { TEST_PANEL_TOKEN, TEST_TOKEN } from "./constants.js";

export const hub = (exports as unknown as { default: { fetch: typeof fetch } }).default;
export const BASE = "https://hub.test";

export const FAKE_CLIS: CliInfo[] = [
  {
    cli: "codex",
    version: "codex-cli 1.0-fake",
    loggedIn: true,
    models: [
      { slug: "fake-big", name: "Fake Big", efforts: ["low", "high", "max"], defaultEffort: "low" },
      { slug: "fake-small", name: "Fake Small", efforts: ["low"] },
    ],
  },
];

export interface FakeRunner {
  ws: WebSocket;
  turns: TurnMessage[];
  logins: LoginMessage[];
  closed: Promise<{ code: number; reason: string }>;
  welcome: Promise<HubToRunner>;
  send(msg: unknown): void;
}

export async function connectRunner(
  token: string,
  opts: {
    protocol?: number;
    clis?: unknown;
    onTurn?: (t: TurnMessage, r: FakeRunner) => void;
    onLogin?: (l: LoginMessage, r: FakeRunner) => void;
    features?: string[];
    onRepo?: (m: RepoSnapshotMessage | RepoFilesMessage, r: FakeRunner) => void;
  } = {},
): Promise<FakeRunner> {
  const res = await hub.fetch(new Request("http://hub.test/runner", { headers: { upgrade: "websocket" } }));
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  let resolveWelcome!: (m: HubToRunner) => void;
  const runner: FakeRunner = {
    ws,
    turns: [],
    logins: [],
    welcome: new Promise<HubToRunner>((r) => (resolveWelcome = r)),
    closed: new Promise((r) => ws.addEventListener("close", (e) => r({ code: e.code, reason: e.reason }))),
    send: (msg) => ws.send(JSON.stringify(msg)),
  };
  const onTurn =
    opts.onTurn ??
    ((t: TurnMessage, r: FakeRunner) =>
      r.send({ type: "result", turnId: t.turnId, ok: true, reply: { text: `fake says: ${t.model ?? "default"} at ${t.effort ?? "default"} effort`, model: `${t.model} · ${t.effort} (codex-cli 1.0-fake)` } }));
  ws.addEventListener("message", (e) => {
    const msg = JSON.parse(e.data as string) as HubToRunner;
    if (msg.type === "welcome") resolveWelcome(msg);
    if (msg.type === "turn") {
      runner.turns.push(msg);
      onTurn(msg, runner);
    }
    if (msg.type === "login") {
      runner.logins.push(msg);
      opts.onLogin?.(msg, runner);
    }
    if (msg.type === "repo_snapshot" || msg.type === "repo_files") opts.onRepo?.(msg, runner);
  });
  runner.send({ type: "hello", protocol: opts.protocol ?? 2, token, version: "test", clis: opts.clis ?? FAKE_CLIS, ...(opts.features ? { features: opts.features } : {}) });
  return runner;
}

export async function mcp() {
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${TEST_TOKEN}` } },
    fetch: (input, init) => hub.fetch(new Request(input, init)),
  });
  const client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
  return client;
}

export type Structured = {
  status: string;
  council: string[];
  synthesis: { moderator: string; content: string } | null;
  opinions: Array<{ counselor: string; kind: string; content: string; model: string | null }>;
};

export const kase = {
  kind: "decision",
  title: "Runner case",
  problem: "Testing runner-backed counselors end to end: the hub dispatches a turn and the runner answers it in time.",
  question: "Does the runner path work?",
  constraints: "Tests only; no network.",
};

/** A logged-in panel session. */
export async function panel() {
  const login = await hub.fetch(
    new Request(`${BASE}/panel/login`, {
      method: "POST",
      body: new URLSearchParams({ token: TEST_PANEL_TOKEN }),
      headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE },
      redirect: "manual",
    }),
  );
  expect(login.status).toBe(303);
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
  return {
    get: (path: string) => hub.fetch(new Request(`${BASE}${path}`, { headers: { cookie }, redirect: "manual" })),
    post: (path: string, fields: Record<string, string> | URLSearchParams) =>
      hub.fetch(
        new Request(`${BASE}${path}`, {
          method: "POST",
          body: new URLSearchParams(fields),
          headers: { cookie, origin: BASE, "content-type": "application/x-www-form-urlencoded" },
          redirect: "manual",
        }),
      ),
  };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The ok/err message a panel redirect carries. */
export function flashOf(res: Response): string {
  const u = new URL(res.headers.get("location") ?? "/", BASE);
  return `${u.searchParams.get("ok") ?? ""}${u.searchParams.get("err") ?? ""}`;
}
