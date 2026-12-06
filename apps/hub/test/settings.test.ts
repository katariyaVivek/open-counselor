import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decryptSecret } from "../src/crypto.js";
import { counselorIdBase } from "../src/config-store.js";
import { BASE, connectRunner, flashOf, hub, kase, mcp, panel, type Structured } from "./helpers.js";

const GEMINI_KEY = "AIzaFAKE-gemini-key-0123456789abcdefWXYZ";
const db = (env as unknown as { DB: D1Database }).DB;

/** Stands in for Google's API: answers model listing and generateContent, and records requests. */
function mockGemini() {
  const calls: Array<{ url: string; headers: Headers; body: any }> = [];
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input as RequestInfo, init);
    if (!req.url.startsWith("https://generativelanguage.googleapis.com/")) return real(input as RequestInfo, init);
    calls.push({ url: req.url, headers: req.headers, body: req.method === "POST" ? await req.json() : null });
    if (req.headers.get("x-goog-api-key") !== GEMINI_KEY) {
      return Response.json({ error: { message: "API key not valid. Please pass a valid API key." } }, { status: 400 });
    }
    if (req.url.includes("/models?")) {
      return Response.json({
        models: [
          { name: "models/gemini-3-pro", displayName: "Gemini 3 Pro", supportedGenerationMethods: ["generateContent"], thinking: true },
          { name: "models/gemini-3-flash", displayName: "Gemini 3 Flash", supportedGenerationMethods: ["generateContent"], thinking: true },
          { name: "models/text-embedding-9", displayName: "Embedding", supportedGenerationMethods: ["embedContent"] },
        ],
      });
    }
    return Response.json({ candidates: [{ content: { parts: [{ text: "thinking...", thought: true }, { text: "Gemini's counsel: ship it." }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } });
  });
  return calls;
}

afterEach(() => vi.restoreAllMocks());

describe("API keys", () => {
  it("checks a key, stores it encrypted, adds its models with effort, and removes it", async () => {
    const calls = mockGemini();
    const p = await panel();

    const bad = await p.post("/panel/connections/keys", { provider: "gemini", key: "AIza-wrong-key-123456", label: "bad" });
    expect(flashOf(bad)).toContain("rejected the key: Google Gemini 400: API key not valid");

    const ok = await p.post("/panel/connections/keys", { provider: "gemini", key: GEMINI_KEY, label: "personal" });
    const loc = ok.headers.get("location") ?? "";
    expect(loc).toMatch(/^\/panel\/council\/add\?source=key%3A[0-9a-f-]{36}&ok=/);

    // Stored encrypted; the panel shows only the last 4 characters.
    const row = await db.prepare("SELECT * FROM api_keys").first<{ ciphertext: string; iv: string; hint: string }>();
    expect(JSON.stringify(row)).not.toContain(GEMINI_KEY);
    expect(row?.hint).toBe("WXYZ");
    expect(await decryptSecret((env as unknown as { KEYS_SECRET: string }).KEYS_SECRET, row!.ciphertext, row!.iv)).toBe(GEMINI_KEY);
    const conn = await (await p.get("/panel/connections")).text();
    expect(conn).toContain("••••WXYZ");
    expect(conn).not.toContain(GEMINI_KEY);
    const events = await db.prepare("SELECT * FROM config_events").all();
    expect(JSON.stringify(events.results)).not.toContain(GEMINI_KEY);

    const source = decodeURIComponent(loc.split("source=")[1].split("&")[0]);
    const models = await (await p.get(`/panel/council/add?source=${encodeURIComponent(source)}`)).text();
    expect(models).toContain("Gemini 3 Pro");
    expect(models).not.toContain("Embedding");

    const added = await p.post("/panel/council/add", { source, model: "gemini-3-pro", effort: "high", in_default: "0" });
    expect(flashOf(added)).toContain("gemini-3-pro-high");

    const client = await mcp();
    const res = await client.callTool({ name: "convene", arguments: { ...kase, counselors: ["gemini-3-pro-high", "mock-a"], wait_seconds: 20 } });
    const s = res.structuredContent as Structured;
    const g = s.opinions.find((o) => o.counselor === "gemini-3-pro-high");
    expect(g).toMatchObject({ kind: "opinion", content: "Gemini's counsel: ship it.", model: "Gemini 3 Pro · high" });
    const gen = calls.find((c) => c.url.includes(":generateContent"))!;
    expect(gen.body.generationConfig).toEqual({ thinkingConfig: { thinkingLevel: "high" } });

    // Removing the key removes its counselors.
    const keyId = source.slice(4);
    await p.post("/panel/connections/keys/remove", { id: keyId });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM counselor_configs WHERE key_id = ?").bind(keyId).first("n")).toBe(0);
    expect(await (await p.get("/panel/connections")).text()).not.toContain("••••WXYZ");
  });

  it("makes readable counselor ids", () => {
    expect(counselorIdBase("openrouter", "openai/gpt-oss-120b:free", "high")).toBe("gpt-oss-120b-free-high");
    expect(counselorIdBase("codex", null, null)).toBe("codex-default");
    expect(counselorIdBase("gemini", "models/gemini-3-pro", null)).toBe("gemini-3-pro");
  });
});

describe("servers", () => {
  it("creates a one-time setup command whose token connects a runner, and revokes it", async () => {
    const p = await panel();
    const res = await p.post("/panel/connections/servers", { name: "vm-2" });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.text();
    const token = /OC_RUNNER_TOKEN=(ocr_[0-9a-f]{64})/.exec(body)?.[1];
    expect(token).toBeTruthy();
    expect(body).toContain(`curl -fsSL ${BASE}/install.sh | sudo OC_RUNNER_TOKEN=`);
    expect(await (await p.get("/panel/connections")).text()).not.toContain(token!); // shown once only
    expect(JSON.stringify((await db.prepare("SELECT * FROM runner_tokens").all()).results)).not.toContain(token!);

    const r = await connectRunner(token!);
    expect(await r.welcome).toEqual({ type: "welcome", runner: "vm-2" });
    r.ws.close(1000, "done");

    const id = (await db.prepare("SELECT id FROM runner_tokens WHERE name = 'vm-2'").first<{ id: string }>())!.id;
    await p.post("/panel/connections/servers/revoke", { id });
    expect((await (await connectRunner(token!)).closed).code).toBe(4001);
  });

  it("serves the install script with this hub's address and no secrets", async () => {
    const res = await hub.fetch(new Request(`${BASE}/install.sh`));
    const script = await res.text();
    expect(res.status).toBe(200);
    expect(script).toContain('HUB="https://hub.test"');
    expect(script).toContain("npm install -g @openai/codex@latest");
    expect(script).not.toMatch(/ocr_[0-9a-f]{10}/);
  });

  it("refuses settings changes without a panel session or from another origin", async () => {
    const anon = await hub.fetch(new Request(`${BASE}/panel/council/add`, { method: "POST", body: new URLSearchParams({ source: "x" }), redirect: "manual" }));
    expect(anon.status).toBe(303);
    expect(anon.headers.get("location")).toBe("/panel/login");
    const p = await panel();
    const cross = await hub.fetch(
      new Request(`${BASE}/panel/connections/servers`, {
        method: "POST",
        body: new URLSearchParams({ name: "evil" }),
        headers: { origin: "https://evil.example", "content-type": "application/x-www-form-urlencoded" },
        redirect: "manual",
      }),
    );
    expect(cross.status).toBe(403);
    void p;
  });
});
