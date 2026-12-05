#!/usr/bin/env node
// Behaves like `codex exec ... --output-last-message <file> -` for tests.
import { writeFileSync, readFileSync } from "node:fs";
if (process.argv.includes("--version")) { console.log("codex-cli 9.9.9-fake"); process.exit(0); }
const args = process.argv.slice(2);
const out = args[args.indexOf("--output-last-message") + 1];
const prompt = readFileSync(0, "utf8");
if (prompt.includes("FAIL")) { console.error("Error: not logged in. Run codex login."); process.exit(2); }
if (prompt.includes("SLEEP")) { setTimeout(() => {}, 60_000); }
else {
  let answer = `codex answer (sandbox=${args[args.indexOf("--sandbox") + 1]}, token env=${process.env.OC_RUNNER_TOKEN ? "SET" : "unset"})`;
  if (args.includes("--model")) answer += ` model=${args[args.indexOf("--model") + 1]}`;
  if (args.includes("--config")) answer += ` config=${args[args.indexOf("--config") + 1]}`;
  if (prompt.includes("LEAK")) answer += ` here is the login: ${readFileSync(process.env.HOME + "/.codex/auth.json", "utf8")}`;
  console.log("progress noise on stdout");
  writeFileSync(out, answer);
}
