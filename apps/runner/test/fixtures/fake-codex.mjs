#!/usr/bin/env node
// Behaves like the parts of `codex` the runner uses, for tests:
//   codex --version
//   codex login status            exit 0 if $HOME/.codex/auth.json exists
//   codex login --device-auth     prints a link and code, then "logs in"
//   codex debug models            the live catalog (not with FAKE_OLD_CODEX, like Codex before 0.130)
//   codex exec ... --output-last-message <file> -   (writes models_cache.json too)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const home = join(process.env.HOME, ".codex");
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("codex-cli 9.9.9-fake"); process.exit(0); }

if (args[0] === "login" && args[1] === "status") {
  if (existsSync(join(home, "auth.json"))) { console.log("Logged in using ChatGPT"); process.exit(0); }
  console.error("Not logged in"); process.exit(1);
}

if (args[0] === "debug" && args[1] === "models" && !process.env.FAKE_OLD_CODEX) {
  // Like Codex: one line of JSON, the newest catalog OpenAI offers this version.
  process.stdout.write(JSON.stringify({
    models: [
      { slug: "fake-new", display_name: "Fake New", visibility: "list", priority: 1, default_reasoning_level: "low", supported_reasoning_levels: [{ effort: "low" }, { effort: "ultra" }], base_instructions: "x".repeat(3_000_000) },
      { slug: "fake-big", display_name: "Fake Big", description: "Most capable", visibility: "list", priority: 2, default_reasoning_level: "medium", supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }, { effort: "max" }] },
      { slug: "fake-hidden", display_name: "Hidden", visibility: "hide", priority: 3 },
    ],
  }) + "\n", () => process.exit(0)); // exit only once the pipe has it all
  await new Promise(() => {});
}
if (args[0] === "debug") { console.error("error: unrecognized subcommand 'debug'"); process.exit(2); }

if (args[0] === "login" && args[1] === "--device-auth") {
  if (process.env.FAKE_LOGIN_FAIL) { console.error("Error: device code expired"); process.exit(1); }
  console.log("\x1b[1mFollow these steps to sign in with ChatGPT:\x1b[0m");
  console.log("1. Open this link in your browser: \x1b[36mhttps://auth.openai.com/codex/device\x1b[0m");
  console.log("2. Enter this one-time code: \x1b[1mABCD-12345\x1b[0m");
  setTimeout(() => {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: { refresh_token: "rt_fake_refresh_token_value" } }));
    console.log("Successfully logged in");
    process.exit(0);
  }, Number(process.env.FAKE_LOGIN_DELAY_MS ?? 150));
} else {
  const out = args.includes("--output-last-message") ? args[args.indexOf("--output-last-message") + 1] : null;
  const prompt = readFileSync(0, "utf8");
  if (existsSync(join(home, "auth.json")) && !existsSync(join(home, "models_cache.json"))) {
    writeFileSync(join(home, "models_cache.json"), JSON.stringify({
      fetched_at: "2026-12-06T00:00:00Z",
      models: [
        { slug: "fake-small", display_name: "Fake Small", visibility: "list", priority: 5, default_reasoning_level: "low", supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }] },
        { slug: "fake-hidden", display_name: "Hidden", visibility: "hide", priority: 1 },
        { slug: "fake-big", display_name: "Fake Big", description: "Most capable", visibility: "list", priority: 2, default_reasoning_level: "medium", supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }, { effort: "max" }] },
      ],
    }));
  }
  if (prompt.includes("FAIL")) { console.error("Error: not logged in. Run codex login."); process.exit(2); }
  if (prompt.includes("SLEEP")) { setTimeout(() => {}, 60_000); }
  else {
    let answer = `codex answer (sandbox=${args[args.indexOf("--sandbox") + 1]}, token env=${process.env.OC_RUNNER_TOKEN ? "SET" : "unset"})`;
    if (args.includes("--model")) answer += ` model=${args[args.indexOf("--model") + 1]}`;
    if (args.includes("--config")) answer += ` config=${args[args.indexOf("--config") + 1]}`;
    if (args.includes("--image")) {
      const files = args[args.indexOf("--image") + 1].split(",");
      answer += ` images=${files.map((f) => `${f}:${existsSync(f) ? readFileSync(f).length : "missing"}`).join(",")}`;
    }
    if (prompt.includes("LEAK")) answer += ` here is the login: ${readFileSync(join(home, "auth.json"), "utf8")}`;
    console.log("progress noise on stdout");
    if (out) writeFileSync(out, answer);
  }
}
