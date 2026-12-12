import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forgetLatestCodexVersion, isOlderVersion } from "../src/cli-updates.js";
import { decryptSecret } from "../src/crypto.js";
import { counselorIdBase } from "../src/config-store.js";
import { chooseCouncil } from "../src/counselors/registry.js";
import { TEST_RUNNER_TOKEN } from "./constants.js";
import { BASE, connectRunner, FAKE_CLIS, flashOf, hub, kase, mcp, panel, sleep, type Structured } from "./helpers.js";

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

  it("adds a custom OpenAI-compatible provider, lists its models, and answers with its key and effort", async () => {
    const CUSTOM_KEY = "sk-custom-0123456789-LMNO";
    const calls: Array<{ url: string; auth: string | null; body: any }> = [];
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input as RequestInfo, init);
      if (!req.url.startsWith("https://llm.example.com/")) return real(input as RequestInfo, init);
      calls.push({ url: req.url, auth: req.headers.get("authorization"), body: req.method === "POST" ? await req.json() : null });
      if (req.headers.get("authorization") !== `Bearer ${CUSTOM_KEY}`) return Response.json({ error: { message: "Invalid API Key" } }, { status: 401 });
      if (req.url === "https://llm.example.com/v1/models") return Response.json({ object: "list", data: [{ id: "big-model" }, { id: "small-model" }] });
      return Response.json({ choices: [{ message: { content: "<think>hmm</think>Custom counsel: test it first." }, finish_reason: "stop" }], usage: { prompt_tokens: 7, completion_tokens: 4 } });
    });
    const p = await panel();

    expect(flashOf(await p.post("/panel/connections/custom", { label: "Mine", base_url: "http://llm.example.com/v1", key: CUSTOM_KEY }))).toContain("must be a full https://");
    expect(flashOf(await p.post("/panel/connections/custom", { label: "Mine", base_url: "https://llm.example.com/v1", key: "sk-wrong-key-000000" }))).toContain("Mine refused the key");

    const ok = await p.post("/panel/connections/custom", { label: "Mine", base_url: "https://llm.example.com/v1/", key: CUSTOM_KEY });
    expect(flashOf(ok)).toContain("Mine saved. 2 models available");
    const source = decodeURIComponent((ok.headers.get("location") ?? "").split("source=")[1].split("&")[0]);
    const row = await db.prepare("SELECT * FROM api_keys WHERE provider = 'custom'").first<{ base_url: string; hint: string }>();
    expect(row).toMatchObject({ base_url: "https://llm.example.com/v1", hint: "LMNO" });
    expect(JSON.stringify(row)).not.toContain(CUSTOM_KEY);

    const addPage = await (await p.get(`/panel/council/add?source=${encodeURIComponent(source)}`)).text();
    expect(addPage).toContain("big-model");
    expect(addPage).toContain("Type a model id");
    expect(await (await p.get("/panel/connections")).text()).toContain("custom · llm.example.com · ••••LMNO");

    expect(flashOf(await p.post("/panel/council/add", { source, model: "big-model", effort: "high", in_default: "0" }))).toContain("big-model-high");
    // A model id it doesn't list can be typed in.
    expect(flashOf(await p.post("/panel/council/add", { source, model: "unlisted-model", effort: "", in_default: "0" }))).toContain("unlisted-model");
    expect(flashOf(await p.post("/panel/council/add", { source, model: "big-model", effort: "ultra", in_default: "0" }))).toContain("doesn't support");

    const client = await mcp();
    const res = await client.callTool({ name: "convene", arguments: { ...kase, counselors: ["big-model-high", "mock-a"], wait_seconds: 20 } });
    const s = res.structuredContent as Structured;
    expect(s.opinions.find((o) => o.counselor === "big-model-high")).toMatchObject({ kind: "opinion", content: "Custom counsel: test it first.", model: "big-model · high" });
    const chat = calls.find((c) => c.url === "https://llm.example.com/v1/chat/completions")!;
    expect(chat.auth).toBe(`Bearer ${CUSTOM_KEY}`);
    expect(chat.body).toMatchObject({ model: "big-model", reasoning_effort: "high" });
  });

  it("accepts a keyless custom provider that doesn't list models", async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input as RequestInfo, init);
      if (!req.url.startsWith("https://selfhosted.example.org/")) return real(input as RequestInfo, init);
      calls.push({ url: req.url, auth: req.headers.get("authorization") });
      if (req.url.endsWith("/models")) return new Response("not found", { status: 404 });
      return Response.json({ choices: [{ message: { content: "Self-hosted says hi." } }] });
    });
    const p = await panel();
    const ok = await p.post("/panel/connections/custom", { label: "Home box", base_url: "https://selfhosted.example.org/api/v1", key: "" });
    expect(flashOf(ok)).toContain("Couldn't list its models");
    const source = decodeURIComponent((ok.headers.get("location") ?? "").split("source=")[1].split("&")[0]);
    const page = await (await p.get(`/panel/council/add?source=${encodeURIComponent(source)}`)).text();
    expect(page).toContain("Couldn't list models");
    expect(page).toContain("Type a model id");
    expect(flashOf(await p.post("/panel/council/add", { source, model: "qwen3:32b", effort: "", in_default: "0" }))).toContain("qwen3");
    const id = (await db.prepare("SELECT id FROM counselor_configs WHERE model = 'qwen3:32b'").first<{ id: string }>())!.id;

    const client = await mcp();
    const res = await client.callTool({ name: "convene", arguments: { ...kase, counselors: [id, "mock-a"], wait_seconds: 20 } });
    expect((res.structuredContent as Structured).opinions.find((o) => o.counselor === id)?.content).toBe("Self-hosted says hi.");
    expect(calls.find((c) => c.url.endsWith("/chat/completions"))?.auth).toBeNull();
  });

  it("makes readable counselor ids", () => {
    expect(counselorIdBase("openrouter", "openai/gpt-oss-120b:free", "high")).toBe("gpt-oss-120b-free-high");
    expect(counselorIdBase("codex", null, null)).toBe("codex-default");
    expect(counselorIdBase("gemini", "models/gemini-3-pro", null)).toBe("gemini-3-pro");
  });
});

describe("seating", () => {
  it("moves a counselor to any seat, and shuffles the default council per council when asked", async () => {
    const p = await panel();
    const r = await connectRunner(TEST_RUNNER_TOKEN);
    await r.welcome;
    for (const [model, effort] of [["fake-big", "low"], ["fake-big", "high"], ["fake-small", "low"]]) {
      await p.post("/panel/council/add", { source: "cli:codex", model, effort, in_default: "1" });
    }
    const order = async () => (await db.prepare("SELECT id FROM counselor_configs ORDER BY position").all<{ id: string }>()).results.map((x) => x.id);
    const before = await order();
    const last = before.at(-1)!;

    // Straight to the top, the others shifting down; a seat that doesn't exist changes nothing.
    expect(flashOf(await p.post("/panel/council/update", { id: last, action: "seat", seat: "1" }))).toContain("is now in seat 1");
    expect(await order()).toEqual([last, ...before.slice(0, -1)]);
    await p.post("/panel/council/update", { id: last, action: "seat", seat: "99" });
    expect((await order())[0]).toBe(last);
    let page = await (await p.get("/panel/council")).text();
    expect(page).toContain('<option value="1" selected>Seat 1 (top)</option>');
    expect(page).toContain('<span class="synth"> · writes the synthesis');

    const firsts = async () => {
      const seen = new Set<string>();
      for (let n = 0; n < 40; n++) {
        const choice = await chooseCouncil(env as never);
        if (!choice.ok) throw new Error(choice.error);
        seen.add(choice.council.map((c) => c.id).join(","));
      }
      return seen;
    };
    expect((await firsts()).size).toBe(1); // in order: the same council every time

    expect(flashOf(await p.post("/panel/council/seating", { seating: "sideways" }))).toContain("Pick how");
    expect(flashOf(await p.post("/panel/council/seating", { seating: "shuffled" }))).toContain("Seating is shuffled");
    const shuffledOrders = await firsts();
    expect(shuffledOrders.size).toBeGreaterThan(1); // 3 counselors, 40 draws: all alike has odds of about 1 in 10^30
    expect(new Set([...shuffledOrders].map((o) => o.split(",").sort().join(","))).size).toBe(1); // same counselors, new order
    page = await (await p.get("/panel/council")).text();
    expect(page).toContain("Seating is shuffled");
    expect(page).not.toContain('<span class="synth"> · writes the synthesis');

    await p.post("/panel/council/seating", { seating: "ordered" });
    expect((await firsts()).size).toBe(1);
    for (const id of await order()) await p.post("/panel/council/update", { id, action: "remove" });
    r.ws.close(1000, "done");
  });

  it("saves the order a counselor was dragged into, and refuses an order that doesn't match the council", async () => {
    const p = await panel();
    const r = await connectRunner(TEST_RUNNER_TOKEN);
    await r.welcome;
    for (const [model, effort] of [["fake-big", "low"], ["fake-big", "high"], ["fake-small", "low"]]) {
      await p.post("/panel/council/add", { source: "cli:codex", model, effort, in_default: "1" });
    }
    const order = async () => (await db.prepare("SELECT id FROM counselor_configs ORDER BY position").all<{ id: string }>()).results.map((x) => x.id);
    const before = await order();

    // The page loads the drag script, and only this page lets scripts run, from the hub itself.
    const res = await p.get("/panel/council");
    const page = await res.text();
    expect(page).toContain('<script src="/panel/council.js" defer></script>');
    expect(page).toContain(`<div class="card" data-id="${before[0]}" data-default="1" data-ready="1">`);
    expect(page).toContain('class="grip" aria-label="Move Fake Big · low: drag, or use the up and down arrow keys"');
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("unsafe-inline'; script");
    expect((await p.get("/panel/connections")).headers.get("content-security-policy")).not.toContain("script-src");
    const js = await p.get("/panel/council.js");
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("text/javascript");
    expect(await js.text()).toContain('fetch("/panel/council/order"');
    expect((await hub.fetch(new Request(`${BASE}/panel/council.js`, { redirect: "manual" }))).status).toBe(303); // panel login first

    const dragged = [before[2], before[0], before[1]];
    const saved = await p.post("/panel/council/order", { order: dragged.join(",") });
    expect(saved.status).toBe(204);
    expect(await order()).toEqual(dragged);
    const events = await db.prepare("SELECT detail FROM config_events WHERE event = 'counselors_reordered'").all<{ detail: string }>();
    expect(events.results.at(-1)?.detail).toContain(dragged.join('","'));

    // Missing, repeated or unknown ids: nothing changes, and the page is told to reload.
    for (const bad of [dragged.slice(0, 2), [dragged[0], dragged[0], dragged[1]], [...dragged.slice(0, 2), "no-such-counselor"], []]) {
      const refused = await p.post("/panel/council/order", { order: bad.join(",") });
      expect(refused.status).toBe(409);
      expect(await order()).toEqual(dragged);
    }
    const cross = await hub.fetch(
      new Request(`${BASE}/panel/council/order`, {
        method: "POST",
        body: new URLSearchParams({ order: before.join(",") }),
        headers: { origin: "https://evil.example", "content-type": "application/x-www-form-urlencoded" },
        redirect: "manual",
      }),
    );
    expect(cross.status).toBe(403);
    expect(await order()).toEqual(dragged);

    for (const id of await order()) await p.post("/panel/council/update", { id, action: "remove" });
    r.ws.close(1000, "done");
  });
});

describe("typed models", () => {
  it("adds a model or effort a server's list doesn't show yet, and runs it", async () => {
    const p = await panel();
    const r = await connectRunner(TEST_RUNNER_TOKEN);
    await r.welcome;
    const page = await (await p.get("/panel/council/add?source=cli%3Acodex")).text();
    expect(page).toContain("Not in the list? Type a model id");
    expect(page).toContain('<option value="max">');

    // Picked from the list, an unknown model or effort is refused; typed in, it's accepted.
    expect(flashOf(await p.post("/panel/council/add", { source: "cli:codex", model: "gpt-brand-new", in_default: "0" }))).toContain("isn't offered");
    expect(flashOf(await p.post("/panel/council/add", { source: "cli:codex", model: "gpt-brand-new", effort: "Bad Effort!", typed: "1", in_default: "0" }))).toContain("isn't valid");
    expect(flashOf(await p.post("/panel/council/add", { source: "cli:codex", model: "gpt-brand-new", effort: "persistent", typed: "1", in_default: "0" }))).toContain("Added gpt-brand-new · persistent");
    expect(flashOf(await p.post("/panel/council/add", { source: "cli:codex", model: "fake-small", effort: "ultra", typed: "1", in_default: "0" }))).toContain("Added Fake Small · ultra");
    const rows = (await db.prepare("SELECT id, typed, efforts FROM counselor_configs WHERE model IN ('gpt-brand-new', 'fake-small') AND effort IN ('persistent', 'ultra') ORDER BY model DESC").all<{ id: string; typed: number; efforts: string }>()).results;
    expect(rows.map((x) => [x.typed, JSON.parse(x.efforts)])).toEqual([
      [1, ["low", "high", "max", "persistent"]],
      [0, ["low", "ultra"]],
    ]);

    const council = await (await p.get("/panel/council")).text();
    const card = council.slice(council.indexOf("gpt-brand-new"), council.indexOf("</div>\n    </div>", council.indexOf("gpt-brand-new")));
    expect(card).toContain("ready");
    expect(council).toContain("typed in");
    expect(council).not.toContain("This model is no longer offered");

    const client = await mcp();
    const res = await client.callTool({ name: "convene", arguments: { ...kase, counselors: [rows[0].id, "mock-a"], wait_seconds: 20 } });
    expect((res.structuredContent as Structured).opinions.find((o) => o.counselor === rows[0].id)?.content).toContain("fake says: gpt-brand-new at persistent effort");
    expect(r.turns.at(-1)).toMatchObject({ cli: "codex", model: "gpt-brand-new", effort: "persistent" });
    for (const x of rows) await p.post("/panel/council/update", { id: x.id, action: "remove" });
    r.ws.close(1000, "done");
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

  it("says when a server's Codex is too old to be offered the newest models", async () => {
    expect(isOlderVersion("codex-cli 0.176.1", "0.177.3")).toBe(true);
    expect(isOlderVersion("codex-cli 0.177.3", "0.177.3")).toBe(false);
    expect(isOlderVersion("codex-cli 0.178.0-alpha.3", "0.177.3")).toBe(false);
    expect(isOlderVersion("codex-cli 1.0-fake", "0.177.3")).toBe(false);

    forgetLatestCodexVersion();
    const npm: string[] = [];
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input as RequestInfo, init);
      if (!req.url.startsWith("https://registry.npmjs.org/")) return real(input as RequestInfo, init);
      npm.push(req.url);
      return Response.json({ name: "@openai/codex", version: "0.177.3" });
    });
    const p = await panel();
    const update = `curl -fsSL ${BASE}/install.sh | sudo bash`;

    const old = await connectRunner(TEST_RUNNER_TOKEN, { clis: [{ ...FAKE_CLIS[0], version: "codex-cli 0.176.1" }] });
    await old.welcome;
    const connections = await (await p.get("/panel/connections")).text();
    expect(connections).toContain("update available");
    expect(connections).toContain("Codex on test-runner is 0.176.1; 0.177.3 is out.");
    const picker = await (await p.get("/panel/council/add?source=cli%3Acodex")).text();
    expect(picker).toContain("Codex on test-runner is 0.176.1; 0.177.3 is out.");
    expect(picker).toContain(update);
    expect(npm).toEqual(["https://registry.npmjs.org/@openai/codex/latest"]); // asked once, then cached
    old.ws.close(1000, "updated");
    await sleep(50);

    const current = await connectRunner(TEST_RUNNER_TOKEN, { clis: [{ ...FAKE_CLIS[0], version: "codex-cli 0.177.3" }] });
    await current.welcome;
    expect(await (await p.get("/panel/connections")).text()).not.toContain("update available");
    const fresh = await (await p.get("/panel/council/add?source=cli%3Acodex")).text();
    expect(fresh).not.toContain("is out.");
    expect(fresh).toContain("the list refreshes every 10 minutes");
    current.ws.close(1000, "done");
  });

  it("serves the install script with this hub's address and no secrets", async () => {
    const res = await hub.fetch(new Request(`${BASE}/install.sh`));
    const script = await res.text();
    expect(res.status).toBe(200);
    expect(script).toContain('HUB="https://hub.test"');
    expect(script).toContain("npm install -g @openai/codex@latest");
    expect(script).toContain('if [ "${OC_ANTIGRAVITY:-}" = 1 ] || [ -x "$AGY" ]; then');
    expect(script).toContain("sudo -iu counselor bash -c 'curl -fsSL https://antigravity.google/cli/install.sh | bash'");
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
