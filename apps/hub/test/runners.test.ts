import { describe, expect, it } from "vitest";
import { TEST_RUNNER_TOKEN } from "./constants.js";
import { connectRunner, flashOf, kase, mcp, panel, sleep, type Structured } from "./helpers.js";

describe("runners and the council", () => {
  it("rejects a bad runner token and an old protocol", async () => {
    expect((await (await connectRunner("not-a-valid-runner-token-at-all")).closed).code).toBe(4001);
    expect((await (await connectRunner(TEST_RUNNER_TOKEN, { protocol: 1 })).closed).code).toBe(4002);
  });

  it("lists a runner's models in the panel and seats them with the chosen effort", async () => {
    const r = await connectRunner(TEST_RUNNER_TOKEN, {
      clis: [
        {
          cli: "codex",
          version: "codex-cli 1.0-fake",
          loggedIn: true,
          models: [
            { slug: "fake-big", name: "Fake Big", efforts: ["low", "high", "max", "NOT OK"], defaultEffort: "low" },
            { slug: "bad slug; rm -rf", name: "evil", efforts: [] },
          ],
        },
        { cli: "not-a-cli", version: "1", loggedIn: true, models: [] },
      ],
    });
    expect(await r.welcome).toEqual({ type: "welcome", runner: "test-runner" });
    const p = await panel();

    // Before setup: nothing from the runner is on councils yet.
    const client = await mcp();
    const before = (await client.callTool({ name: "list_counselors", arguments: {} })).structuredContent as { counselors: Array<{ id: string }> };
    expect(before.counselors.some((c) => c.id.startsWith("fake"))).toBe(false);

    const add = await (await p.get("/panel/council/add?source=cli%3Acodex")).text();
    expect(add).toContain("Fake Big");
    expect(add).not.toContain("evil"); // invalid model slugs are dropped
    expect(add).toContain('<option value="max">');
    expect(add).not.toContain("NOT OK");

    // Unsupported effort is refused; a supported one is saved.
    const refused = await p.post("/panel/council/add", { source: "cli:codex", model: "fake-big", effort: "ultra", in_default: "1" });
    expect(flashOf(refused)).toContain("doesn't support");
    const added = await p.post("/panel/council/add", { source: "cli:codex", model: "fake-big", effort: "high", in_default: "1" });
    expect(added.headers.get("location")).toMatch(/^\/panel\/council\?ok=/);

    const council = await (await p.get("/panel/council")).text();
    expect(council).toContain("Fake Big");
    expect(council).toContain("fake-big-high");
    expect(council).toContain("writes the synthesis");

    const list = (await client.callTool({ name: "list_counselors", arguments: {} })).structuredContent as {
      counselors: Array<{ id: string; adapter: string; model: string; default: boolean }>;
    };
    expect(list.counselors[0]).toEqual({ id: "fake-big-high", adapter: "runner", model: "Fake Big · high", default: true });

    // The default council is now the owner's choice.
    const res = await client.callTool({ name: "convene", arguments: { ...kase, wait_seconds: 20 } });
    const s = res.structuredContent as Structured;
    expect(s.council).toEqual(["fake-big-high"]);
    expect(s.status).toBe("done");
    expect(r.turns[0]).toMatchObject({ cli: "codex", model: "fake-big", effort: "high" });
    expect(s.opinions[0].content).toContain("fake says: fake-big at high effort");

    // Explicit councils still work, and the first named moderates.
    const res2 = await client.callTool({ name: "convene", arguments: { ...kase, counselors: ["fake-big-high", "mock-a"], wait_seconds: 20 } });
    const s2 = res2.structuredContent as Structured;
    expect(s2.status).toBe("done");
    expect(s2.synthesis?.moderator).toBe("fake-big-high");

    // Changing the effort renames the counselor; ordering and removal work.
    await p.post("/panel/council/add", { source: "cli:codex", model: "fake-big", effort: "low", in_default: "0" });
    let changed = await p.post("/panel/council/update", { id: "fake-big-low", action: "effort", effort: "max" });
    expect(flashOf(changed)).toContain("fake-big-max");
    changed = await p.post("/panel/council/update", { id: "fake-big-max", action: "up" });
    const order = await (await p.get("/panel/council")).text();
    expect(order.indexOf("fake-big-max")).toBeLessThan(order.indexOf("fake-big-high"));
    await p.post("/panel/council/update", { id: "fake-big-max", action: "remove" });
    expect(await (await p.get("/panel/council")).text()).not.toContain("fake-big-max");

    r.ws.close(1000, "done");
  });

  it("offers Antigravity models from a runner, and says how to sign in on the server when it isn't", async () => {
    const p = await panel();
    const agy = { cli: "antigravity", version: "agy 1.6.0", loggedIn: true, models: [{ slug: "gemini-4-flash", name: "Gemini 4 Flash", efforts: ["low", "medium", "high"] }] };
    const r = await connectRunner(TEST_RUNNER_TOKEN, { clis: [agy] });
    await r.welcome;
    expect(await (await p.get("/panel/connections")).text()).toContain("Antigravity (Google)");
    expect(flashOf(await p.post("/panel/council/add", { source: "cli:antigravity", model: "gemini-4-flash", effort: "high", in_default: "0" }))).toContain("gemini-4-flash-high");
    const client = await mcp();
    const res = await client.callTool({ name: "convene", arguments: { ...kase, counselors: ["gemini-4-flash-high", "mock-a"], wait_seconds: 20 } });
    expect((res.structuredContent as Structured).opinions.find((o) => o.counselor === "gemini-4-flash-high")?.kind).toBe("opinion");
    expect(r.turns[0]).toMatchObject({ cli: "antigravity", model: "gemini-4-flash", effort: "high" });
    r.ws.close(1000, "done");

    const out = await connectRunner(TEST_RUNNER_TOKEN, { clis: [{ ...agy, loggedIn: false, models: [] }] });
    await out.welcome;
    const page = await (await p.get("/panel/connections")).text();
    expect(page).toContain("not signed in");
    expect(page).toContain("sudo -iu counselor /home/counselor/.local/bin/agy");
    out.ws.close(1000, "done");
  });

  it("explains why the default council can't sit when the server is offline", async () => {
    const p = await panel();
    const r = await connectRunner(TEST_RUNNER_TOKEN);
    await r.welcome;
    await p.post("/panel/council/add", { source: "cli:codex", model: "fake-small", effort: "low", in_default: "1" });
    r.ws.close(1000, "bye");
    await sleep(50);
    const page = await (await p.get("/panel/council")).text();
    expect(page).toContain("Your server is offline");
    const client = await mcp();
    const res = await client.callTool({ name: "convene", arguments: kase });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("None of the default counselors can answer");
  });

  it("relays a ChatGPT sign-in from the panel, and hides unexpected links", async () => {
    const p = await panel();
    let mode: "good" | "evil" = "good";
    const r = await connectRunner(TEST_RUNNER_TOKEN, {
      clis: [{ cli: "codex", version: "codex-cli 1.0-fake", loggedIn: false, models: [] }],
      onLogin: (l, runner) => {
        const url = mode === "good" ? "https://auth.openai.com/codex/device" : "https://evil.example/phish";
        runner.send({ type: "login_update", loginId: l.loginId, state: "pending", url, code: "ABCD-12345" });
      },
    });
    await r.welcome;
    const conn = await (await p.get("/panel/connections")).text();
    expect(conn).toContain("Sign in with ChatGPT");

    const start = await p.post("/panel/connections/login", { runner: "test-runner", cli: "codex" });
    const loc = start.headers.get("location") ?? "";
    expect(loc).toMatch(/^\/panel\/connections\/login\/[0-9a-f-]{36}$/);
    await sleep(50);
    const pending = await (await p.get(loc)).text();
    expect(pending).toContain('href="https://auth.openai.com/codex/device"');
    expect(pending).toContain("ABCD-12345");
    expect(pending).toContain("Only enter this code if you tapped Sign in here yourself");
    expect(pending).toContain('http-equiv="refresh"');

    const loginId = loc.split("/").pop()!;
    r.send({ type: "login_update", loginId, state: "done" });
    await sleep(50);
    expect(await (await p.get(loc)).text()).toContain("is signed in on test-runner");

    mode = "evil";
    const start2 = await p.post("/panel/connections/login", { runner: "test-runner", cli: "codex" });
    await sleep(50);
    const evil = await (await p.get(start2.headers.get("location")!)).text();
    expect(evil).not.toContain("evil.example");
    expect(evil).toContain("unexpected sign-in link");

    // Another runner can't answer for this sign-in.
    r.ws.close(1000, "done");
  });

  it("records runner failures as errors on the council", async () => {
    const p = await panel();
    const r = await connectRunner(TEST_RUNNER_TOKEN, {
      onTurn: (t, runner) => runner.send({ type: "result", turnId: t.turnId, ok: false, error: "codex exited 1: usage limit reached" }),
    });
    await r.welcome;
    await p.post("/panel/council/add", { source: "cli:codex", model: "fake-big", effort: "max", in_default: "0" });
    const client = await mcp();
    const res = await client.callTool({ name: "convene", arguments: { ...kase, counselors: ["fake-big-max", "mock-a"], wait_seconds: 20 } });
    const fake = (res.structuredContent as Structured).opinions.find((o) => o.counselor === "fake-big-max");
    expect(fake?.kind).toBe("error");
    expect(fake?.content).toContain("usage limit reached");
    r.ws.close(1000, "done");
  });

  it("sends a case's images to the runner with the turn", async () => {
    const p = await panel();
    const r = await connectRunner(TEST_RUNNER_TOKEN);
    await r.welcome;
    await p.post("/panel/council/add", { source: "cli:codex", model: "fake-big", effort: "high", in_default: "0" });
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const client = await mcp();
    const res = await client.callTool({
      name: "convene",
      arguments: { ...kase, counselors: ["fake-big-high", "mock-a"], pack: { media: [{ name: "chart.png", data: png }] }, wait_seconds: 20 },
    });
    expect((res.structuredContent as Structured).opinions.find((o) => o.counselor === "fake-big-high")?.kind).toBe("opinion");
    const user = r.turns[0].messages.find((m) => m.role === "user")!;
    expect(user.images).toEqual([{ name: "chart.png", mimeType: "image/png", data: png }]);
    expect(user.content).toContain('<image name="chart.png" type="image/png"');
    r.ws.close(1000, "done");
  });

  it("won't start a follow-up while the council is still working", async () => {
    const p = await panel();
    const r = await connectRunner(TEST_RUNNER_TOKEN, { onTurn: () => {} }); // never answers
    await r.welcome;
    await p.post("/panel/council/add", { source: "cli:codex", model: "fake-small", effort: "low", in_default: "0" });
    const client = await mcp();
    const res = await client.callTool({ name: "convene", arguments: { ...kase, counselors: ["fake-small-low", "mock-a"], wait_seconds: 1 } });
    const s = res.structuredContent as Structured & {
      session_id: string;
      progress: { answered: number; total: number };
      next_call: { tool: string; arguments: { session_id: string; wait_seconds: number } } | null;
      waiting_on: string[];
    };
    expect(s.status).toBe("running");
    // A running report says exactly what to call next, and how far the council has got.
    expect(s.next_call).toEqual({ tool: "get_session", arguments: { session_id: s.session_id, wait_seconds: 55 } });
    expect(s.progress.total).toBe(2);
    expect(s.waiting_on).toContain("fake-small-low");
    expect((res.content as Array<{ text: string }>)[0].text).toContain(`Next: call get_session with session_id "${s.session_id}" and wait_seconds 55`);
    const f = await client.callTool({
      name: "follow_up",
      arguments: { session_id: s.session_id, evidence: "Error: timed out after 30s at dispatch (hub.ts:12)", wait_seconds: 0 },
    });
    expect(f.isError).toBe(true);
    expect((f.content as Array<{ text: string }>)[0].text).toContain("still working");
    r.ws.close(1000, "done");
  });
});
