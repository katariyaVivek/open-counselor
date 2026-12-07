import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { CliInfo, CliModel, LoginState, RunnerCli } from "@open-counselor/core";
import { childEnv, claudeCodeAdapter, codexAdapter, detectVersion, exec, geminiCliAdapter, type Adapter } from "./adapters.js";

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

/** Reads the model catalog Codex caches after it has talked to OpenAI once. */
export async function readCodexModels(codexHome: string): Promise<CliModel[] | null> {
  let raw: string;
  try {
    raw = await readFile(join(codexHome, "models_cache.json"), "utf8");
  } catch {
    return null;
  }
  try {
    const data = JSON.parse(raw) as { models?: unknown };
    const list = Array.isArray(data.models) ? data.models : [];
    type Entry = {
      slug?: unknown;
      display_name?: unknown;
      description?: unknown;
      visibility?: unknown;
      priority?: unknown;
      default_reasoning_level?: unknown;
      supported_reasoning_levels?: Array<{ effort?: unknown }>;
    };
    return (list as Entry[])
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
      let models = await readCodexModels(codexHome);
      if (ok && !models && !warmedUp) {
        // A fresh login has no model catalog until Codex talks to OpenAI once.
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

/** Claude Code accepts these aliases for its current models. */
export const CLAUDE_CODE_MODELS: CliModel[] = [
  { slug: "opus", name: "Claude Opus (latest)", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high" },
  { slug: "sonnet", name: "Claude Sonnet (latest)", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high" },
  { slug: "haiku", name: "Claude Haiku (latest)", efforts: [] },
];

/**
 * Claude Code, if the owner installed it. Sign-in happens on the server
 * (`claude auth login` as the runner's user): its login isn't a device-code
 * flow the panel can relay.
 */
export function claudeCodeDriver(bin = "claude"): CliDriver {
  const loggedIn = async (): Promise<boolean | null> => {
    try {
      const res = await exec(bin, ["auth", "status", "--json"], { input: "", cwd: tmpdir(), timeoutMs: 20_000, env: childEnv() });
      const start = res.stdout.indexOf("{");
      if (start < 0) return res.code === 0 ? null : false;
      const json = JSON.parse(res.stdout.slice(start)) as { loggedIn?: unknown };
      return typeof json.loggedIn === "boolean" ? json.loggedIn : null;
    } catch {
      return null;
    }
  };
  return {
    cli: "claude-code",
    bin,
    adapter: (model, effort) => claudeCodeAdapter(bin, model, effort),
    async inspect() {
      const version = await detectVersion(bin);
      if (!version) return null;
      return { cli: "claude-code", version, loggedIn: await loggedIn(), models: CLAUDE_CODE_MODELS };
    },
  };
}
