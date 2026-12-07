import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Subscription CLIs as counselors. Each turn runs the official CLI in a fresh,
 * empty temp directory, in read-only / answer-only mode, with the prompt on
 * stdin. The CLI keeps its own login; this code never reads it except to scrub
 * it from output (see secrets.ts).
 */

export interface RunResult {
  text: string;
  model: string;
}

export interface Adapter {
  id: string;
  /** Executable name or path. */
  bin: string;
  /** Builds argv for one turn. `outFile` is a path the CLI may write its answer to. */
  args(outFile: string): string[];
  /** Extracts the answer from what the CLI produced. */
  parse(stdout: string, outFileText: string | null): string;
}

const PROMPT_TAIL = "Answer the case above as a counselor, following the instructions. Do not run tools.";

export function codexAdapter(bin = "codex", model?: string, effort?: string, id = "codex"): Adapter {
  return {
    id,
    bin,
    args: (outFile) => [
      "exec",
      "--skip-git-repo-check",
      "--sandbox",
      "read-only",
      "--ephemeral",
      "--color",
      "never",
      ...(model ? ["--model", model] : []),
      ...(effort ? ["--config", `model_reasoning_effort="${effort}"`] : []),
      "--output-last-message",
      outFile,
      "-",
    ],
    parse: (stdout, outFileText) => (outFileText?.trim() ? outFileText : stdout).trim(),
  };
}

export function geminiCliAdapter(bin = "gemini", model?: string): Adapter {
  return {
    id: "gemini-cli",
    bin,
    args: () => [
      "--approval-mode",
      "plan",
      "--skip-trust",
      "--output-format",
      "json",
      ...(model ? ["--model", model] : []),
      "--prompt",
      PROMPT_TAIL,
    ],
    parse: (stdout) => {
      const start = stdout.indexOf("{");
      if (start >= 0) {
        try {
          const json = JSON.parse(stdout.slice(start)) as { response?: unknown; error?: { message?: string } };
          if (json.error?.message) throw new Error(json.error.message);
          if (typeof json.response === "string") return json.response.trim();
        } catch (err) {
          if (err instanceof Error && !(err instanceof SyntaxError)) throw err;
        }
      }
      return stdout.trim();
    },
  };
}

/**
 * Claude Code in print mode, answer-only: no built-in tools, no MCP servers,
 * no saved session. Offered only if the owner installs it (OC_CLIS); whether
 * using a Claude subscription this way suits them is the owner's call.
 */
export function claudeCodeAdapter(bin = "claude", model?: string, effort?: string, id = "claude-code"): Adapter {
  return {
    id,
    bin,
    args: () => [
      "--print",
      "--output-format",
      "json",
      "--tools",
      "",
      "--strict-mcp-config",
      "--no-session-persistence",
      ...(model ? ["--model", model] : []),
      ...(effort ? ["--effort", effort] : []),
    ],
    parse: (stdout) => {
      const start = stdout.indexOf("{");
      if (start < 0) return stdout.trim();
      let json: { result?: unknown; is_error?: unknown; subtype?: unknown };
      try {
        json = JSON.parse(stdout.slice(start)) as typeof json;
      } catch {
        return stdout.trim();
      }
      if (json.is_error === true) throw new Error(`claude-code: ${typeof json.result === "string" ? json.result : String(json.subtype ?? "error")}`);
      return typeof json.result === "string" ? json.result.trim() : "";
    },
  };
}

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Runs a command with stdin, a timeout, an output cap, and a scrubbed environment. */
export function exec(bin: string, args: string[], opts: { input: string; cwd: string; timeoutMs: number; env: NodeJS.ProcessEnv }): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const cap = (buf: string, chunk: Buffer) => (buf.length < MAX_OUTPUT_BYTES ? buf + chunk.toString("utf8") : buf);
    child.stdout.on("data", (c: Buffer) => (stdout = cap(stdout, c)));
    child.stderr.on("data", (c: Buffer) => (stderr = cap(stderr, c)));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000).unref();
    }, opts.timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
    child.stdin.on("error", () => {}); // CLI may exit before reading all input
    child.stdin.end(opts.input);
  });
}

/** Environment for CLI children: everything except the runner's own settings. */
export function childEnv(parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(parent)) if (!k.startsWith("OC_")) env[k] = v;
  env.NO_COLOR = "1";
  env.TERM = "dumb";
  return env;
}

export async function runAdapter(adapter: Adapter, prompt: string, timeoutMs: number): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `oc-${adapter.id}-`));
  const outFile = join(dir, ".answer.txt");
  try {
    const res = await exec(adapter.bin, adapter.args(outFile), { input: prompt, cwd: dir, timeoutMs, env: childEnv() });
    if (res.timedOut) throw new Error(`${adapter.id} timed out after ${Math.round(timeoutMs / 1000)}s`);
    if (res.code !== 0) {
      const tail = (res.stderr || res.stdout).trim().split("\n").slice(-6).join("\n").slice(-800);
      throw new Error(`${adapter.id} exited with code ${res.code}${tail ? `: ${tail}` : ""}`);
    }
    const outText = await readFile(outFile, "utf8").catch(() => null);
    const text = adapter.parse(res.stdout, outText);
    if (!text) throw new Error(`${adapter.id} produced no answer`);
    return text;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Returns the CLI's version string, or null if it isn't installed. */
export async function detectVersion(bin: string): Promise<string | null> {
  try {
    const res = await exec(bin, ["--version"], { input: "", cwd: tmpdir(), timeoutMs: 20_000, env: childEnv() });
    if (res.code !== 0) return null;
    return (res.stdout || res.stderr).trim().split("\n")[0].slice(0, 80) || "unknown";
  } catch {
    return null;
  }
}
