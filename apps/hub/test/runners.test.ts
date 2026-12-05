import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { HubToRunner, TurnMessage } from "@open-counselor/core";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { TEST_RUNNER_TOKEN, TEST_TOKEN } from "./constants.js";

const hub = (exports as unknown as { default: { fetch: typeof fetch } }).default;

interface FakeRunner {
  ws: WebSocket;
  turns: TurnMessage[];
  closed: Promise<{ code: number; reason: string }>;
  welcome: Promise<HubToRunner>;
}

async function connectRunner(
  token: string,
  onTurn: (t: TurnMessage, ws: WebSocket) => void = (t, ws) =>
    ws.send(JSON.stringify({ type: "result", turnId: t.turnId, ok: true, reply: { text: `fake-cli says: ${t.counselorId} answering`, model: "fake-cli 1.0" } })),
): Promise<FakeRunner> {
  const res = await hub.fetch(new Request("http://hub.test/runner", { headers: { upgrade: "websocket" } }));
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  const turns: TurnMessage[] = [];
  let resolveWelcome!: (m: HubToRunner) => void;
  const welcome = new Promise<HubToRunner>((r) => (resolveWelcome = r));
  const closed = new Promise<{ code: number; reason: string }>((r) =>
    ws.addEventListener("close", (e) => r({ code: e.code, reason: e.reason })),
  );
  ws.addEventListener("message", (e) => {
    const msg = JSON.parse(e.data as string) as HubToRunner;
    if (msg.type === "welcome") resolveWelcome(msg);
    if (msg.type === "turn") {
      turns.push(msg);
      onTurn(msg, ws);
    }
  });
  ws.send(JSON.stringify({ type: "hello", protocol: 1, token, version: "test", counselors: [{ id: "fake-cli", model: "fake-cli 1.0" }, { id: "BAD ID!", model: "x" }] }));
  return { ws, turns, closed, welcome };
}

async function mcp() {
  const transport = new StreamableHTTPClientTransport(new URL("http://hub.test/mcp"), {
    requestInit: { headers: { authorization: `Bearer ${TEST_TOKEN}` } },
    fetch: (input, init) => hub.fetch(new Request(input, init)),
  });
  const client = new Client({ name: "runner-test", version: "0" });
  await client.connect(transport);
  return client;
}

type Structured = {
  status: string;
  council: string[];
  synthesis: { moderator: string; content: string } | null;
  opinions: Array<{ counselor: string; kind: string; content: string; model: string | null }>;
};

const kase = { title: "Runner case", problem: "Testing runner-backed counselors.", question: "Does it work?" };

describe("runners", () => {
  it("rejects a bad runner token", async () => {
    const r = await connectRunner("not-a-valid-runner-token-at-all");
    expect((await r.closed).code).toBe(4001);
  });

  it("puts runner counselors on councils and records their answers", async () => {
    const r = await connectRunner(TEST_RUNNER_TOKEN);
    const welcome = await r.welcome;
    expect(welcome).toEqual({ type: "welcome", runner: "test-runner", accepted: ["fake-cli"] });

    const client = await mcp();
    const list = await client.callTool({ name: "list_counselors", arguments: {} });
    const counselors = (list.structuredContent as { counselors: Array<{ id: string; adapter: string }> }).counselors;
    expect(counselors[0]).toMatchObject({ id: "fake-cli", adapter: "runner" }); // subscriptions first

    const res = await client.callTool({
      name: "convene",
      arguments: { ...kase, counselors: ["fake-cli", "mock-a"], wait_seconds: 20 },
    });
    const s = res.structuredContent as Structured;
    expect(s.status).toBe("done");
    const fake = s.opinions.find((o) => o.counselor === "fake-cli");
    expect(fake).toMatchObject({ kind: "opinion", model: "fake-cli 1.0" });
    expect(fake?.content).toContain("fake-cli says");
    expect(s.synthesis?.moderator).toBe("fake-cli"); // first in council order moderates
    expect(r.turns.length).toBe(2); // opinion + synthesis
    expect(r.turns[0].messages[0].role).toBe("system");
    r.ws.close(1000, "done");
  });

  it("records an error when the runner drops mid-turn", async () => {
    const r = await connectRunner(TEST_RUNNER_TOKEN, (_t, ws) => ws.close(1001, "going away"));
    await r.welcome;
    const client = await mcp();
    const res = await client.callTool({
      name: "convene",
      arguments: { ...kase, counselors: ["fake-cli", "mock-a"], wait_seconds: 20 },
    });
    const s = res.structuredContent as Structured;
    expect(s.status).toBe("done");
    const fake = s.opinions.find((o) => o.counselor === "fake-cli");
    expect(fake?.kind).toBe("error");
    expect(fake?.content).toMatch(/runner disconnected|no runner is online/);
  });

  it("does not offer runner counselors when no runner is connected", async () => {
    const client = await mcp();
    const res = await client.callTool({ name: "convene", arguments: { ...kase, counselors: ["fake-cli"] } });
    expect(res.isError).toBe(true);
  });

  it("relays runner failures as recorded errors", async () => {
    const r = await connectRunner(TEST_RUNNER_TOKEN, (t, ws) =>
      ws.send(JSON.stringify({ type: "result", turnId: t.turnId, ok: false, error: "codex exited 1: not logged in" })),
    );
    await r.welcome;
    const client = await mcp();
    const res = await client.callTool({ name: "convene", arguments: { ...kase, counselors: ["fake-cli", "mock-a"], wait_seconds: 20 } });
    const fake = (res.structuredContent as Structured).opinions.find((o) => o.counselor === "fake-cli");
    expect(fake?.content).toContain("not logged in");
    r.ws.close(1000, "done");
  });
});
