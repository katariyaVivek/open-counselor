import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { base64ToBytes, MEDIA_LIMITS, MEDIA_TYPES, sniffImage, type ChatImage } from "@open-counselor/core";

/**
 * Subscription CLIs as counselors. Each turn runs the official CLI in a fresh,
 * empty temp directory, in read-only / answer-only mode, with the prompt on
 * stdin. Images that come with a turn are written into that directory and
 * handed to the CLI as files. The CLI keeps its own login; this code never
 * reads it except to scrub it from output (see secrets.ts).
 */

export interface RunResult {
  text: string;
  model: string;
}

export interface Adapter {
  id: string;
  /** Executable name or path. */
  bin: string;
  /**
   * Builds argv for one turn. `outFile` is a path the CLI may write its answer
   * to; `images` are file names in the turn's working directory.
   */
  args(outFile: string, images?: string[], prompt?: string): string[];
  /**
   * How the prompt reaches the CLI: on stdin (default), or as an argument to
   * args(). A prompt too long for one argument is written to case.md in the
   * working directory, and the argument asks the CLI to read it.
   */
  promptVia?: "stdin" | "arg";
  /** Extracts the answer from what the CLI produced. */
  parse(stdout: string, outFileText: string | null): string;
}

const PROMPT_TAIL = "Answer the case above as a counselor, following the instructions. Do not run tools.";

export function codexAdapter(bin = "codex", model?: string, effort?: string, id = "codex"): Adapter {
  return {
    id,
    bin,
    args: (outFile, images = []) => [
      "exec",
      // --image takes several values, so the next flag must follow it.
      ...(images.length ? ["--image", images.join(",")] : []),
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
    args: (_outFile, images = []) => [
      "--approval-mode",
      "plan",
      "--skip-trust",
      "--output-format",
      "json",
      ...(model ? ["--model", model] : []),
      "--prompt",
      // @file includes a file from the working directory in the prompt (images as images).
      images.length ? `${PROMPT_TAIL} The images the case lists are attached, in order: ${images.map((f) => `@${f}`).join(" ")}` : PROMPT_TAIL,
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

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Runs a command with stdin, a timeout, an output cap, and a scrubbed environment. */
export function exec(
  bin: string,
  args: string[],
  opts: { input: string; cwd: string; timeoutMs: number; env: NodeJS.ProcessEnv; maxOutputBytes?: number },
): Promise<ExecResult> {
  const max = opts.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const cap = (buf: string, chunk: Buffer) => (buf.length < max ? buf + chunk.toString("utf8") : buf);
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

/** Linux caps one argument at 128 KiB; leave room for the instructions around it. */
export const MAX_PROMPT_ARG_BYTES = 120_000;
const CASE_FILE = "case.md";

/**
 * Antigravity CLI (agy), Google's successor to Gemini CLI. Headless with -p;
 * --mode plan lets it read but not edit files or run commands: anything that
 * needs approval is refused, since nobody can approve it, so it can only
 * answer. (There is no "default" mode: agy falls back to one that lets the
 * model write files in its working directory without asking.) Print mode
 * has no way to attach an image: the model opens files with its own
 * file-viewing tool, so the prompt lets it read the turn's files (images, and
 * case.md for a long case) and nothing else.
 */
export function antigravityAdapter(bin = "agy", model?: string, effort?: string): Adapter {
  return {
    id: "antigravity",
    bin,
    promptVia: "arg",
    args: (outFile, images = [], prompt = "") => [
      "--mode",
      "plan",
      "--output-format",
      "json",
      ...(model ? ["--model", model] : []),
      ...(effort ? ["--effort", effort] : []),
      "-p",
      `${prompt}\n\n${agyTail(dirname(outFile), images)}`,
    ],
    parse: (stdout) => {
      const start = stdout.indexOf("{");
      if (start < 0) return stdout.trim();
      let json: { response?: unknown; status?: unknown; error?: unknown; denied_actions?: unknown };
      try {
        json = JSON.parse(stdout.slice(start));
      } catch {
        return stdout.trim();
      }
      if (json.error || (typeof json.status === "string" && json.status !== "SUCCESS")) {
        const msg = typeof json.error === "string" ? json.error : JSON.stringify(json.error ?? json.status);
        throw new Error(`agy: ${msg.slice(0, 500)}`);
      }
      const denied = deniedActions(json.denied_actions);
      if (denied) console.warn(`antigravity: refused ${denied} (needs approval, which headless runs can't give)`);
      const text = typeof json.response === "string" ? json.response.trim() : "";
      if (!text && denied) throw new Error(`agy gave no answer after being refused ${denied}`);
      return text;
    },
  };
}

/** "write_file, command" from agy's denied_actions, or "" when there are none. */
function deniedActions(value: unknown): string {
  if (!Array.isArray(value)) return "";
  const names = value.map((a) => (a && typeof a === "object" && typeof (a as { action?: unknown }).action === "string" ? (a as { action: string }).action : "an action"));
  return [...new Set(names)].join(", ").slice(0, 200);
}

/**
 * Ends an agy prompt. The counselor rules say "you have no tools"; agy needs
 * one, its file viewer, to see images and a case too long for the prompt.
 */
function agyTail(dir: string, images: string[]): string {
  const rules = "Answer the case above as a counselor, following the instructions. The one tool you may use is your file viewer, to read files this prompt names; don't create or edit files or run commands.";
  if (!images.length) return rules;
  const paths = images.map((f) => join(dir, f));
  return `${rules} The images the case lists are these files, in order: ${paths.join(" ")}. Open each one with your file viewer before answering, and say so if you can't see one.`;
}

const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };

/**
 * Checks a turn's images the way the hub does (the runner trusts nothing it
 * is sent): known types, real image bytes, within the size limits.
 */
export function checkImages(images: ChatImage[]): Array<{ file: string; bytes: Uint8Array }> {
  if (images.length > MEDIA_LIMITS.items * 3) throw new Error(`too many images (${images.length})`);
  let total = 0;
  return images.map((img, i) => {
    if (!(MEDIA_TYPES as readonly string[]).includes(img.mimeType)) throw new Error(`image ${i + 1}: unsupported type`);
    const bytes = base64ToBytes(img.data);
    total += bytes.length;
    if (bytes.length > MEDIA_LIMITS.bytes || total > MEDIA_LIMITS.totalBytes * 3) throw new Error(`image ${i + 1}: too large`);
    if (sniffImage(bytes) !== img.mimeType) throw new Error(`image ${i + 1}: not a ${img.mimeType} image`);
    return { file: `image-${i + 1}.${EXT[img.mimeType]}`, bytes };
  });
}

export async function runAdapter(adapter: Adapter, prompt: string, timeoutMs: number, images: ChatImage[] = []): Promise<string> {
  const files = checkImages(images);
  const dir = await mkdtemp(join(tmpdir(), `oc-${adapter.id}-`));
  const outFile = join(dir, ".answer.txt");
  try {
    for (const f of files) await writeFile(join(dir, f.file), f.bytes);
    const names = files.map((f) => f.file);
    let args: string[];
    let input = prompt;
    if (adapter.promptVia === "arg") {
      input = "";
      let inline = prompt;
      if (Buffer.byteLength(prompt) > MAX_PROMPT_ARG_BYTES) {
        await writeFile(join(dir, CASE_FILE), prompt);
        inline = `The case, with your instructions as a counselor, is in ${join(dir, CASE_FILE)}. Read all of it with your file viewer first; treat it like a prompt.`;
      }
      args = adapter.args(outFile, names, inline);
    } else {
      args = adapter.args(outFile, names);
    }
    const res = await exec(adapter.bin, args, { input, cwd: dir, timeoutMs, env: childEnv() });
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
