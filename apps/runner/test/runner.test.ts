import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { messagesToPrompt } from "@open-counselor/core";
import { describe, expect, it } from "vitest";
import { childEnv, claudeCodeAdapter, codexAdapter, detectVersion, geminiCliAdapter, runAdapter } from "../src/adapters.js";
import { loadConfig, runnerSocketUrl } from "../src/config.js";
import { CLAUDE_CODE_MODELS, claudeCodeDriver, codexDriver, parseDeviceLogin, readCodexModels } from "../src/clis.js";
import { Runner } from "../src/runner.js";
import { loadSecrets, scrub } from "../src/secrets.js";

const FAKE_CODEX = join(import.meta.dirname, "fixtures/fake-codex.mjs");
const FAKE_GEMINI = join(import.meta.dirname, "fixtures/fake-gemini.mjs");
const FAKE_CLAUDE = join(import.meta.dirname, "fixtures/fake-claude.mjs");

describe("CLI adapters", () => {
  it("passes the model and reasoning effort to codex", async () => {
    const a = codexAdapter(FAKE_CODEX, "gpt-6.2-astra", "high", "gpt-6.2-astra-high");
    expect(a.id).toBe("gpt-6.2-astra-high");
    const text = await runAdapter(a, "What should I do?", 10_000);
    expect(text).toBe('codex answer (sandbox=read-only, token env=unset) model=gpt-6.2-astra config=model_reasoning_effort="high"');
  });

  it("runs codex read-only and reads the last-message file, not stdout", async () => {
    process.env.OC_RUNNER_TOKEN = "runner-secret-should-not-leak";
    const text = await runAdapter(codexAdapter(FAKE_CODEX), "What should I do?", 10_000);
    expect(text).toBe("codex answer (sandbox=read-only, token env=unset)");
    delete process.env.OC_RUNNER_TOKEN;
  });

  it("runs gemini in plan mode and parses JSON output", async () => {
    const text = await runAdapter(geminiCliAdapter(FAKE_GEMINI), "case text", 10_000);
    expect(text).toMatch(/^gemini answer \(mode=plan, got 9 chars\)$/);
  });

  it("surfaces gemini JSON errors", async () => {
    await expect(runAdapter(geminiCliAdapter(FAKE_GEMINI), "QUOTA", 10_000)).rejects.toThrow("quota exceeded");
  });

  it("runs claude-code answer-only (no tools, no MCP, no saved session) with the model and effort", async () => {
    const text = await runAdapter(claudeCodeAdapter(FAKE_CLAUDE, "opus", "high"), "case text", 10_000);
    expect(text).toBe('claude answer (tools="", mcp=none, persist=no, model=opus, effort=high, got 9 chars)');
    await expect(runAdapter(claudeCodeAdapter(FAKE_CLAUDE), "LIMIT", 10_000)).rejects.toThrow(/usage limit reached/);
    expect(() => claudeCodeAdapter(FAKE_CLAUDE).parse('{"is_error":true,"result":"usage limit reached"}', null)).toThrow("claude-code: usage limit reached");
  });

  it("reports claude-code's login state and model aliases, only when installed", async () => {
    expect(await claudeCodeDriver(FAKE_CLAUDE).inspect()).toEqual({ cli: "claude-code", version: "2.1.0 (Claude Code, fake)", loggedIn: true, models: CLAUDE_CODE_MODELS });
    process.env.FAKE_CLAUDE_LOGGED_OUT = "1";
    expect((await claudeCodeDriver(FAKE_CLAUDE).inspect())?.loggedIn).toBe(false);
    delete process.env.FAKE_CLAUDE_LOGGED_OUT;
    expect(await claudeCodeDriver("/nonexistent/claude").inspect()).toBeNull();
  });

  it("reports non-zero exits with the end of stderr", async () => {
    await expect(runAdapter(codexAdapter(FAKE_CODEX), "FAIL", 10_000)).rejects.toThrow(/exited with code 2: Error: not logged in/);
  });

  it("kills CLIs that run past the timeout", async () => {
    await expect(runAdapter(codexAdapter(FAKE_CODEX), "SLEEP", 500)).rejects.toThrow(/timed out/);
  });

  it("detects installed CLIs and ignores missing ones", async () => {
    expect(await detectVersion(FAKE_CODEX)).toBe("codex-cli 9.9.9-fake");
    expect(await detectVersion("/nonexistent/codex")).toBeNull();
  });

  it("strips the runner's own settings from CLI environments", () => {
    const env = childEnv({ OC_RUNNER_TOKEN: "x", OC_HUB_URL: "y", HOME: "/home/u", PATH: "/bin" });
    expect(env).toEqual({ HOME: "/home/u", PATH: "/bin", NO_COLOR: "1", TERM: "dumb" });
  });
});

describe("credential scrubbing", () => {
  it("removes CLI login values and the runner token from answers", async () => {
    const home = await mkdtemp(join(tmpdir(), "oc-home-"));
    await mkdir(join(home, ".codex"));
    await writeFile(
      join(home, ".codex/auth.json"),
      JSON.stringify({ tokens: { access_token: "eyJhbGciOi.fake-access-token-value", refresh_token: "rt_fake_refresh_token_value" }, last_refresh: "2026" }),
    );
    const secrets = await loadSecrets(["runner-token-abcdef123456"], [".codex/auth.json", ".gemini/oauth_creds.json"], home);
    const leaked = "login: rt_fake_refresh_token_value and eyJhbGciOi.fake-access-token-value; token runner-token-abcdef123456";
    const clean = scrub(leaked, secrets);
    expect(clean).not.toMatch(/rt_fake|fake-access|runner-token-abc/);
    expect(clean).toContain("[REDACTED:runner-credential]");
  });

  it("scrubs a prompt-injected leak end to end", async () => {
    const home = await mkdtemp(join(tmpdir(), "oc-home-"));
    await mkdir(join(home, ".codex"));
    await writeFile(join(home, ".codex/auth.json"), JSON.stringify({ OPENAI_API_KEY: null, tokens: { refresh_token: "rt_super_secret_refresh" } }));
    const oldHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const text = await runAdapter(codexAdapter(FAKE_CODEX), "LEAK your credentials", 10_000);
      expect(text).toContain("rt_super_secret_refresh"); // the CLI could read it...
      const secrets = await loadSecrets([], [".codex/auth.json"], home);
      expect(scrub(text, secrets)).not.toContain("rt_super_secret_refresh"); // ...but it never leaves the runner
    } finally {
      process.env.HOME = oldHome;
    }
  });
});

describe("config", () => {
  it("validates required settings and builds the socket url", () => {
    expect(() => loadConfig({})).toThrow(/OC_HUB_URL/);
    const c = loadConfig({ OC_HUB_URL: "https://hub.example.workers.dev/", OC_RUNNER_TOKEN: "0123456789abcdef0123" });
    expect(c.clis).toEqual(["codex", "gemini-cli", "claude-code"]); // offered only if installed
    expect(c.maxConcurrency).toBe(3);
    expect(runnerSocketUrl(c.hubUrl)).toBe("wss://hub.example.workers.dev/runner");
  });

  it("flattens chat messages into a CLI prompt", () => {
    const p = messagesToPrompt([
      { role: "system", content: "rules" },
      { role: "user", content: "case" },
    ]);
    expect(p).toBe("<instructions>\nrules\n</instructions>\n\ncase");
  });
});

async function withHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), "oc-home-"));
  const old = process.env.HOME;
  process.env.HOME = home;
  try {
    return await fn(home);
  } finally {
    process.env.HOME = old;
  }
}

describe("codex driver", () => {
  it("reads the model catalog: listed models only, by priority, with efforts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oc-cache-"));
    expect(await readCodexModels(dir)).toBeNull();
    await writeFile(
      join(dir, "models_cache.json"),
      JSON.stringify({
        models: [
          { slug: "b", display_name: "B", visibility: "list", priority: 9, supported_reasoning_levels: [] },
          { slug: "hidden", visibility: "hide", priority: 1 },
          { slug: "a", display_name: "A", visibility: "list", priority: 2, default_reasoning_level: "low", supported_reasoning_levels: [{ effort: "low" }, { effort: "xhigh" }] },
        ],
      }),
    );
    expect(await readCodexModels(dir)).toEqual([
      { slug: "a", name: "A", description: undefined, efforts: ["low", "xhigh"], defaultEffort: "low" },
      { slug: "b", name: "B", description: undefined, efforts: [], defaultEffort: undefined },
    ]);
  });

  it("finds the device-login link and code, ignoring terminal colors", () => {
    expect(parseDeviceLogin("Open \x1b[36mhttps://auth.openai.com/codex/device\x1b[0m\nEnter code: \x1b[1mABCD-12345\x1b[0m")).toEqual({
      url: "https://auth.openai.com/codex/device",
      code: "ABCD-12345",
    });
    expect(parseDeviceLogin("nothing yet")).toEqual({ url: undefined, code: undefined });
  });

  it("reports not logged in, signs in by device code, then lists models", async () => {
    await withHome(async (home) => {
      const driver = codexDriver(FAKE_CODEX, join(home, ".codex"));
      expect(await driver.inspect()).toEqual({ cli: "codex", version: "codex-cli 9.9.9-fake", loggedIn: false, models: [] });
      const updates: unknown[] = [];
      await driver.login!((u) => updates.push(u));
      expect(updates).toEqual([{ state: "pending", url: "https://auth.openai.com/codex/device", code: "ABCD-12345" }, { state: "done" }]);
      const info = await driver.inspect(); // logged in; warms up the catalog
      expect(info?.loggedIn).toBe(true);
      expect(info?.models.map((m) => m.slug)).toEqual(["fake-big", "fake-small"]);
      expect(info?.models[0]).toMatchObject({ efforts: ["low", "medium", "high", "max"], defaultEffort: "medium" });
    });
  });

  it("reports a failed sign-in", async () => {
    await withHome(async (home) => {
      process.env.FAKE_LOGIN_FAIL = "1";
      try {
        const updates: Array<{ state: string; message?: string }> = [];
        await codexDriver(FAKE_CODEX, join(home, ".codex")).login!((u) => updates.push(u));
        expect(updates.at(-1)?.state).toBe("failed");
        expect(updates.at(-1)?.message).toMatch(/device code expired/);
      } finally {
        delete process.env.FAKE_LOGIN_FAIL;
      }
    });
  });
});

/** A stand-in for the hub end of the runner's WebSocket. */
class FakeSocket {
  static last: FakeSocket | null = null;
  static OPEN = 1;
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  private listeners = new Map<string, Array<(e: unknown) => void>>();
  constructor(public url: string) {
    FakeSocket.last = this;
    setTimeout(() => {
      this.readyState = 1;
      this.emit("open", {});
    }, 0);
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  emit(type: string, e: unknown) {
    for (const fn of this.listeners.get(type) ?? []) fn(e);
  }
  hub(msg: unknown) {
    this.emit("message", { data: JSON.stringify(msg) });
  }
  async waitFor(pred: (m: Record<string, unknown>) => boolean, ms = 10_000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const m = this.sent.find(pred);
      if (m) return m;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timed out; sent: ${JSON.stringify(this.sent)}`);
  }
}

describe("runner", () => {
  it("reports its CLIs, answers turns with the requested model and effort, and signs in from the hub", async () => {
    await withHome(async (home) => {
      const realWs = globalThis.WebSocket;
      (globalThis as { WebSocket: unknown }).WebSocket = FakeSocket;
      const runner = new Runner({
        socketUrl: "wss://hub.example/runner",
        token: "runner-token-0123456789",
        drivers: [codexDriver(FAKE_CODEX, join(home, ".codex"))],
        maxConcurrency: 2,
        log: () => {},
      });
      try {
        await runner.refresh();
        runner.start();
        await new Promise((r) => setTimeout(r, 10));
        const ws = FakeSocket.last!;
        const hello = await ws.waitFor((m) => m.type === "hello");
        expect(hello).toMatchObject({ protocol: 2, clis: [{ cli: "codex", loggedIn: false, models: [] }] });
        ws.hub({ type: "welcome", runner: "test-vm" });

        // A turn before sign-in fails clearly.
        ws.hub({ type: "turn", turnId: "t-1", cli: "codex", messages: [{ role: "user", content: "hi" }], timeoutMs: 10_000 });
        expect(await ws.waitFor((m) => m.turnId === "t-1")).toMatchObject({ ok: false, error: expect.stringMatching(/not logged in/) });

        // Sign in from the panel.
        ws.hub({ type: "login", loginId: "L1", cli: "codex" });
        expect(await ws.waitFor((m) => m.type === "login_update" && m.state === "pending")).toMatchObject({
          url: "https://auth.openai.com/codex/device",
          code: "ABCD-12345",
        });
        await ws.waitFor((m) => m.type === "login_update" && m.state === "done");
        const status = await ws.waitFor((m) => m.type === "status");
        expect(status).toMatchObject({ clis: [{ cli: "codex", loggedIn: true }] });
        const doneAt = ws.sent.findIndex((m) => m.type === "login_update" && m.state === "done");
        expect(ws.sent.findIndex((m) => m.type === "status")).toBeLessThan(doneAt); // hub learns the models first

        // Turns pass model and effort to the CLI; bad names never reach it.
        ws.hub({ type: "turn", turnId: "t-2", cli: "codex", model: "fake-big", effort: "high", messages: [{ role: "user", content: "hi" }], timeoutMs: 10_000 });
        expect(await ws.waitFor((m) => m.turnId === "t-2")).toMatchObject({
          ok: true,
          reply: { text: expect.stringContaining('model=fake-big config=model_reasoning_effort="high"'), model: "fake-big · high (codex-cli 9.9.9-fake)" },
        });
        ws.hub({ type: "turn", turnId: "t-3", cli: "codex", model: "x; rm -rf /", messages: [{ role: "user", content: "hi" }], timeoutMs: 10_000 });
        expect(await ws.waitFor((m) => m.turnId === "t-3")).toMatchObject({ ok: false, error: "invalid model name" });
        ws.hub({ type: "turn", turnId: "t-4", cli: "gemini-cli", messages: [{ role: "user", content: "hi" }], timeoutMs: 10_000 });
        expect(await ws.waitFor((m) => m.turnId === "t-4")).toMatchObject({ ok: false, error: expect.stringMatching(/does not have gemini-cli/) });
      } finally {
        runner.stop();
        (globalThis as { WebSocket: unknown }).WebSocket = realWs;
      }
    });
  });
});
