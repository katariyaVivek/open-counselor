import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { CliInfo, CliModel, LoginState, RunnerCli } from "@open-counselor/core";
import { MODEL_SLUG } from "@open-counselor/core";
import { antigravityAdapter, childEnv, codexAdapter, detectVersion, exec, geminiCliAdapter, type Adapter } from "./adapters.js";

export interface LoginUpdate {
  state: LoginState;
  url?: string;
  code?: string;
  message?: string;
}

/** One subscription CLI the runner can drive. */
export interface CliDriver {
  cli: RunnerCli;
  bin: string;
  adapter(model?: string, effort?: string): Adapter;
  /** Version, login state and models; null if the CLI isn't installed. */
  inspect(): Promise<CliInfo | null>;
  /** Device-code login, reporting progress. Resolves when finished. */
  login?(onUpdate: (u: LoginUpdate) => void): Promise<void>;
}

const LOGIN_TIMEOUT_MS = 15 * 60_000;
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;

/** Codex's model catalog ({ "models": [...] }) as CliModels: listed models only, by priority. */
export function parseCodexCatalog(raw: string): CliModel[] | null {
  try {
    const data = JSON.parse(raw) as { models?: unknown };
    if (!Array.isArray(data?.models)) return null;
    type Entry = {
      slug?: unknown;
      display_name?: unknown;
      description?: unknown;
      visibility?: unknown;
      priority?: unknown;
      default_reasoning_level?: unknown;
      supported_reasoning_levels?: Array<{ effort?: unknown }>;
    };
    return (data.models as Entry[])
      .filter((m) => typeof m?.slug === "string" && (m.visibility === undefined || m.visibility === "list"))
      .sort((a, b) => (Number(a.priority) || 999) - (Number(b.priority) || 999))
      .map((m) => {
        const efforts = Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels.map((l) => String(l?.effort ?? "")).filter(Boolean)
          : [];
        const def = typeof m.default_reasoning_level === "string" ? m.default_reasoning_level : undefined;
        return {
          slug: String(m.slug),
          name: typeof m.display_name === "string" ? m.display_name : String(m.slug),
          description: typeof m.description === "string" ? m.description : undefined,
          efforts,
          defaultEffort: def && efforts.includes(def) ? def : undefined,
        };
      });
  } catch {
    return null;
  }
}

/** Reads the model catalog Codex caches after it has talked to OpenAI once. */
export async function readCodexModels(codexHome: string): Promise<CliModel[] | null> {
  let raw: string;
  try {
    raw = await readFile(join(codexHome, "models_cache.json"), "utf8");
  } catch {
    return null;
  }
  return parseCodexCatalog(raw);
}

/**
 * Asks Codex for its live catalog (`codex debug models`, Codex 0.130+). Codex
 * refetches it from OpenAI when its cache is older than 5 minutes or was written
 * by another Codex version, so models appear as soon as Codex offers them,
 * without spending a turn. Null if this Codex can't say.
 */
export async function listCodexModels(bin: string): Promise<CliModel[] | null> {
  try {
    const res = await exec(bin, ["debug", "models"], { input: "", cwd: tmpdir(), timeoutMs: 60_000, env: childEnv(), maxOutputBytes: 32 * 1024 * 1024 });
    if (res.code !== 0) return null;
    // One line of JSON; anything else on stdout (a stray log line) is skipped.
    const line = res.stdout.split("\n").find((l) => l.trimStart().startsWith("{"));
    const models = line ? parseCodexCatalog(line) : null;
    return models?.length ? models : null;
  } catch {
    return null;
  }
}

/** Pulls the sign-in link and one-time code out of a device-login transcript. */
export function parseDeviceLogin(output: string): { url?: string; code?: string } {
  const text = output.replace(ANSI, "");
  const url = text.match(/https:\/\/[^\s"'<>)]+/)?.[0];
  const code = text.match(/\b([A-Z0-9]{4,5}-[A-Z0-9]{4,6})\b/)?.[1];
  return { url, code };
}

export function codexDriver(bin = "codex", codexHome = process.env.CODEX_HOME || join(homedir(), ".codex")): CliDriver {
  let warmedUp = false;
  const loggedIn = async () => {
    try {
      const res = await exec(bin, ["login", "status"], { input: "", cwd: tmpdir(), timeoutMs: 20_000, env: childEnv() });
      return res.code === 0;
    } catch {
      return false;
    }
  };
  return {
    cli: "codex",
    bin,
    adapter: (model, effort) => codexAdapter(bin, model, effort),
    async inspect() {
      const version = await detectVersion(bin);
      if (!version) return null;
      const ok = await loggedIn();
      let models = (ok ? await listCodexModels(bin) : null) ?? (await readCodexModels(codexHome));
      if (ok && !models && !warmedUp) {
        // Codex before 0.130 has no `debug models`, and a fresh login has no
        // cached catalog until Codex talks to OpenAI once.
        warmedUp = true;
        const dir = await mkdtemp(join(tmpdir(), "oc-warmup-"));
        try {
          await exec(bin, ["exec", "--skip-git-repo-check", "--sandbox", "read-only", "--ephemeral", "-"], {
            input: "Reply with one word: ok",
            cwd: dir,
            timeoutMs: 120_000,
            env: childEnv(),
          });
        } catch {
          // best effort
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
        models = await readCodexModels(codexHome);
      }
      return { cli: "codex", version, loggedIn: ok, models: models ?? [] };
    },
    login(onUpdate) {
      return new Promise<void>((resolve) => {
        let output = "";
        let reported = false;
        let finished = false;
        const child = spawn(bin, ["login", "--device-auth"], { cwd: tmpdir(), env: childEnv(), stdio: ["ignore", "pipe", "pipe"] });
        const finish = (u: LoginUpdate) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          onUpdate(u);
          resolve();
        };
        const timer = setTimeout(() => {
          child.kill("SIGTERM");
          finish({ state: "failed", message: "The sign-in wasn't completed within 15 minutes." });
        }, LOGIN_TIMEOUT_MS);
        const onData = (chunk: Buffer) => {
          if (output.length < 64_000) output += chunk.toString("utf8");
          const { url, code } = parseDeviceLogin(output);
          if (!reported && url && code) {
            reported = true;
            onUpdate({ state: "pending", url, code });
          }
        };
        child.stdout.on("data", onData);
        child.stderr.on("data", onData);
        child.on("error", (err) => finish({ state: "failed", message: err.message }));
        child.on("close", (code) => {
          if (code === 0) finish({ state: "done" });
          else {
            const tail = output.replace(ANSI, "").trim().split("\n").slice(-3).join(" ").slice(-300);
            finish({ state: "failed", message: `codex login exited with code ${code}${tail ? `: ${tail}` : ""}` });
          }
        });
      });
    },
  };
}

export function geminiCliDriver(bin = "gemini", model?: string): CliDriver {
  return {
    cli: "gemini-cli",
    bin,
    adapter: (m) => geminiCliAdapter(bin, m ?? model),
    async inspect() {
      const version = await detectVersion(bin);
      if (!version) return null;
      const models: CliModel[] = model ? [{ slug: model, name: model, efforts: [] }] : [];
      return { cli: "gemini-cli", version, loggedIn: null, models };
    },
  };
}

/** Efforts offered for Antigravity models; `agy models` doesn't say which each supports. */
export const ANTIGRAVITY_EFFORTS = ["low", "medium", "high"];
const EFFORT_IN_SLUG = /-(minimal|low|medium|high|xhigh|max)$/i;

/**
 * Reads `agy models`: one model per line, its slug first and a label after
 * it. Headers, bullets and colours are skipped.
 */
export function parseAgyModels(output: string): CliModel[] {
  const models: CliModel[] = [];
  for (const raw of output.replace(ANSI, "").split("\n")) {
    const line = raw.replace(/^[\s*•●○◦>-]+/, "").trim();
    const m = /^([a-z0-9][a-z0-9._:/-]*[a-z0-9])(?:\s+(.*))?$/i.exec(line);
    if (!m || !/[-.]/.test(m[1]) || !/[a-z]/i.test(m[1]) || !MODEL_SLUG.test(m[1])) continue;
    if (models.some((x) => x.slug === m[1])) continue;
    let label = (m[2] ?? "").replace(/^[-–—:|]\s*/, "").trim();
    if (/^\(.*\)$/.test(label)) label = label.slice(1, -1).trim();
    // Slugs like gemini-4-hydrogen-high already name their effort; offer none on top.
    const efforts = EFFORT_IN_SLUG.test(m[1]) ? [] : ANTIGRAVITY_EFFORTS;
    models.push({ slug: m[1], name: label || m[1], efforts });
  }
  return models;
}

/** Antigravity CLI. Sign-in happens on the server (agy's own login); the panel shows how. */
export function antigravityDriver(bin = "agy"): CliDriver {
  const run = (args: string[]) => exec(bin, args, { input: "", cwd: tmpdir(), timeoutMs: 30_000, env: childEnv() });
  return {
    cli: "antigravity",
    bin,
    adapter: (model, effort) => antigravityAdapter(bin, model, effort),
    async inspect() {
      const version = await detectVersion(bin);
      if (!version) return null;
      let loggedIn: boolean | null = null;
      let models: CliModel[] = [];
      try {
        const usage = await run(["usage", "--json"]);
        const out = `${usage.stdout}\n${usage.stderr}`;
        if (usage.code === 0) loggedIn = true;
        else if (/auth|sign.?in|log.?in/i.test(out)) loggedIn = false;
      } catch {
        // leave unknown
      }
      if (loggedIn !== false) {
        try {
          const res = await run(["models"]);
          if (res.code === 0) models = parseAgyModels(res.stdout);
          else if (/auth|sign.?in|log.?in/i.test(res.stderr + res.stdout)) loggedIn = false;
        } catch {
          // no models
        }
      }
      return { cli: "antigravity", version, loggedIn, models };
    },
  };
}
