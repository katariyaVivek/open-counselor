import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { accountsIn, deployedUrlIn, jsonArrayIn, localConfig, parseJsonc, sourceCommit } from "../setup.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const SETUP = join(here, "..", "setup.mjs");
const REAL_CONFIG = join(here, "..", "..", "apps", "hub", "wrangler.jsonc");

let hub;
let stateFile;

const state = () => JSON.parse(readFileSync(stateFile, "utf8"));
const setState = (patch) => writeFileSync(stateFile, JSON.stringify({ ...(safeState() ?? {}), ...patch }));
const safeState = () => {
  try {
    return state();
  } catch {
    return undefined;
  }
};

function setup(...args) {
  const r = spawnSync(process.execPath, [SETUP, ...args], {
    env: { ...process.env, OC_HUB_DIR: hub, OC_WRANGLER_JS: join(here, "fake-wrangler.mjs"), FAKE_WRANGLER_STATE: stateFile, CLOUDFLARE_ACCOUNT_ID: "" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { code: r.status, out: r.stdout + r.stderr };
}

const localIds = () => {
  const c = parseJsonc(readFileSync(join(hub, "wrangler.local.jsonc"), "utf8"));
  return { db: c.d1_databases[0].database_id, kv: c.kv_namespaces[0].id };
};

beforeEach(() => {
  hub = mkdtempSync(join(tmpdir(), "oc-setup-test-"));
  copyFileSync(REAL_CONFIG, join(hub, "wrangler.jsonc"));
  stateFile = join(hub, "fake-account.json");
  setState({ signedIn: true });
});

describe("npm run setup", () => {
  it("sets up a fresh account end to end", () => {
    const { code, out } = setup();
    expect(code, out).toBe(0);
    const s = state();
    expect(s.d1.map((d) => d.name)).toEqual(["open-counselor"]);
    expect(s.kv.map((k) => k.title)).toEqual(["open-counselor-oauth"]);
    expect(localIds()).toEqual({ db: s.d1[0].uuid, kv: s.kv[0].id });
    expect(s.migrated).toBe(true);
    expect(s.secrets.sort()).toEqual(["KEYS_SECRET", "PANEL_TOKEN"]);
    expect(out).toContain("Control panel  https://open-counselor-hub.test-sub.workers.dev/panel");
    expect(out).toContain("MCP URL        https://open-counselor-hub.test-sub.workers.dev/mcp");
    expect(out).toMatch(/Panel token {4}[0-9a-f]{64}/);
    // Migrations run before the deploy that needs them; everything uses the generated config.
    const calls = s.calls.join("\n");
    expect(calls.indexOf("d1 migrations apply")).toBeLessThan(calls.indexOf("deploy --config"));
    expect(s.calls.filter((c) => c.startsWith("deploy") || c.startsWith("d1 migrations")).every((c) => c.includes(join(hub, "wrangler.local.jsonc")))).toBe(true);
    // The deploy records the source commit: as the version's tag and message, and as GIT_COMMIT for /health.
    const commit = sourceCommit();
    expect(commit).toMatch(/^[0-9a-f]{40}(-dirty)?$/);
    const deployCall = s.calls.find((c) => c.startsWith("deploy"));
    expect(deployCall).toContain(`--tag ${commit.slice(0, 12)}`);
    expect(deployCall).toContain(`--var GIT_COMMIT:${commit}`);
  });

  it("finds no commit outside git", () => {
    expect(sourceCommit(tmpdir())).toBeNull();
  });

  it("reuses everything on a rerun and never rotates secrets", () => {
    expect(setup().code).toBe(0);
    const first = localIds();
    const { code, out } = setup();
    expect(code, out).toBe(0);
    const s = state();
    expect(s.d1).toHaveLength(1);
    expect(s.kv).toHaveLength(1);
    expect(localIds()).toEqual(first);
    expect(s.secretWrites.sort()).toEqual(["KEYS_SECRET", "PANEL_TOKEN"]); // only from the first run
    expect(out).toContain("PANEL_TOKEN kept, KEYS_SECRET kept");
    expect(out).not.toContain("Panel token ");
  });

  it("picks up where a failed run stopped", () => {
    setState({ failNextDeploy: true });
    const failed = setup();
    expect(failed.code).toBe(1);
    expect(failed.out).toContain("Deploying failed");
    expect(failed.out).toContain("run `npm run setup` again to continue");
    const again = setup();
    expect(again.code, again.out).toBe(0);
    expect(state().d1).toHaveLength(1); // not created twice
    expect(state().kv).toHaveLength(1);
    expect(state().secrets.sort()).toEqual(["KEYS_SECRET", "PANEL_TOKEN"]);
  });

  it("adopts a hub set up by hand with the old steps", () => {
    setState({
      d1: [{ uuid: "existing-db", name: "open-counselor" }],
      kv: [{ id: "existing-kv", title: "OAUTH_KV" }],
      deployed: true,
      secrets: ["PANEL_TOKEN", "KEYS_SECRET", "RUNNER_TOKENS"],
    });
    const { code, out } = setup();
    expect(code, out).toBe(0);
    expect(localIds()).toEqual({ db: "existing-db", kv: "existing-kv" });
    expect(state().secretWrites).toBeUndefined();
    expect(state().calls.some((c) => c.includes("create"))).toBe(false);
  });

  it("rotates the panel token only when asked", () => {
    expect(setup().code).toBe(0);
    const { code, out } = setup("--rotate-panel-token");
    expect(code, out).toBe(0);
    expect(state().secretWrites.filter((n) => n === "PANEL_TOKEN")).toHaveLength(2);
    expect(state().secretWrites.filter((n) => n === "KEYS_SECRET")).toHaveLength(1);
    expect(out).toMatch(/Panel token {4}[0-9a-f]{64}/);
  });

  it("explains how to sign in when it can't open a browser", () => {
    setState({ signedIn: false });
    const { code, out } = setup();
    expect(code).toBe(1);
    expect(out).toContain("Not signed in to Cloudflare");
    expect(out).toContain("CLOUDFLARE_API_TOKEN");
    expect(state().d1).toHaveLength(0);
  });

  it("asks which account to use when the login sees several", () => {
    setState({ accounts: [{ name: "Work", id: "1".repeat(32) }, { name: "Home", id: "2".repeat(32) }] });
    const { code, out } = setup();
    expect(code).toBe(1);
    expect(out).toContain(`CLOUDFLARE_ACCOUNT_ID=${"2".repeat(32)} npm run setup   # Home`);
  });

  it("dry run on a fresh account changes nothing", () => {
    const { code, out } = setup("--dry-run");
    expect(code, out).toBe(0);
    expect(out).toContain("Ledger database open-counselor: would be created");
    expect(out).toContain("OAuth storage open-counselor-oauth: would be created");
    expect(out).toContain("PANEL_TOKEN would be set, KEYS_SECRET would be set");
    const s = state();
    expect(s.d1).toHaveLength(0);
    expect(s.kv).toHaveLength(0);
    expect(s.deployed).toBeUndefined();
    expect(existsSync(join(hub, "wrangler.local.jsonc"))).toBe(false);
    expect(s.calls.some((c) => /create|apply|deploy|login/.test(c))).toBe(false);
  });

  it("dry run on a set-up hub reports pending migrations and kept secrets", () => {
    setState({
      d1: [{ uuid: "existing-db", name: "open-counselor" }],
      kv: [{ id: "existing-kv", title: "OAUTH_KV" }],
      deployed: true,
      secrets: ["PANEL_TOKEN", "KEYS_SECRET"],
    });
    const { code, out } = setup("--dry-run");
    expect(code, out).toBe(0);
    expect(out).toContain("Ledger database open-counselor (existing, existing-db)");
    expect(out).toContain("Migrations: would apply 0001_init.sql, 0002_config.sql");
    expect(out).toContain("PANEL_TOKEN kept, KEYS_SECRET kept");
    expect(state().calls.some((c) => /create|apply|deploy/.test(c))).toBe(false);
  });

  it("rejects unknown options", () => {
    const { code, out } = setup("--yolo");
    expect(code).toBe(2);
    expect(out).toContain("Unknown option: --yolo");
  });
});

describe("setup helpers", () => {
  it("parses JSONC without touching strings", () => {
    const parsed = parseJsonc(`{
      // a comment
      "url": "https://example.com/a//b", /* block */ "list": [1, 2,],
      "quote": "say \\"hi\\" // not a comment",
    }`);
    expect(parsed).toEqual({ url: "https://example.com/a//b", list: [1, 2], quote: 'say "hi" // not a comment' });
  });

  it("parses the real wrangler.jsonc", () => {
    const c = parseJsonc(readFileSync(REAL_CONFIG, "utf8"));
    expect(c.name).toBe("open-counselor-hub");
    expect(c.d1_databases[0].binding).toBe("DB");
  });

  it("fills in ids and leaves the rest of the config alone", () => {
    const base = parseJsonc(readFileSync(REAL_CONFIG, "utf8"));
    const out = parseJsonc(localConfig(base, { databaseId: "d", kvId: "k" }));
    expect(out.d1_databases[0].database_id).toBe("d");
    expect(out.kv_namespaces[0].id).toBe("k");
    expect(out.env.test).toEqual(base.env.test);
    expect(out.main).toBe(base.main);
  });

  it("reads wrangler output", () => {
    expect(jsonArrayIn('▲ [WARNING] proxy\n\n[{"a":1}]\n')).toEqual([{ a: 1 }]);
    expect(accountsIn("│ My Account │ " + "b".repeat(32) + " │")).toEqual([{ name: "My Account", id: "b".repeat(32) }]);
    expect(deployedUrlIn("Deployed\n  https://x.y.workers.dev\nCurrent")).toBe("https://x.y.workers.dev");
  });
});
