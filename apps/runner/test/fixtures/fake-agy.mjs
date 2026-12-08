#!/usr/bin/env node
// Behaves like the parts of Antigravity CLI (agy) the runner uses, for tests:
//   agy --version | agy usage --json | agy models | agy --mode plan --output-format json [--model m] [--effort e] -p "<prompt>"
// FAKE_AGY_LOGGED_OUT=1 makes it answer like an unauthenticated install.
import { existsSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("agy 1.6.0-fake"); process.exit(0); }
const loggedOut = process.env.FAKE_AGY_LOGGED_OUT === "1";
if (args[0] === "usage") {
  if (loggedOut) { console.error("Error: authentication required. Run agy to sign in."); process.exit(1); }
  console.log(JSON.stringify({ quota: [] })); process.exit(0);
}
if (args[0] === "models") {
  if (loggedOut) { console.error("Error: authentication required."); process.exit(1); }
  console.log("\x1b[1mAvailable models\x1b[0m\n  gemini-4-hydrogen-high   Gemini 4 Hydrogen (High)\n  • gemini-4-flash   Gemini 4 Flash\n  claude-sonnet-5-5 (Claude Sonnet 5.5)\n");
  process.exit(0);
}
const prompt = args.includes("-p") ? args[args.indexOf("-p") + 1] : "";
if (prompt.includes("WRITE")) { console.log(JSON.stringify({ status: "SUCCESS", response: "", denied_actions: [{ action: "write_file", display_name: "Edit" }] })); process.exit(0); }
if (prompt.includes("BLOCKED")) { console.log(JSON.stringify({ status: "ERROR", error: "quota exhausted until 18:00" })); process.exit(0); }
// Like the real model: it reads only absolute paths the prompt names, and only if told it may use its file viewer.
const mayRead = prompt.includes("The one tool you may use is your file viewer");
const paths = mayRead ? prompt.match(/\/\S+\.(?:md|png|jpg|webp|gif)\b/g) ?? [] : [];
const caseFile = paths.find((p) => p.endsWith("/case.md"));
const read = caseFile && existsSync(caseFile) ? ` read case.md (${readFileSync(caseFile, "utf8").length} chars)` : "";
const refs = paths.filter((p) => !p.endsWith(".md")).map((p) => `${p.split("/").pop()}:${existsSync(p) ? "ok" : "missing"}`);
const flag = (f) => (args.includes(f) ? args[args.indexOf(f) + 1] : "none");
const response = `agy answer (mode=${flag("--mode")}, format=${flag("--output-format")}, model=${flag("--model")}, effort=${flag("--effort")}, prompt ${prompt.length} chars${read}${refs.length ? `, images ${refs.join(" ")}` : ""})`;
console.error("note: an action needing approval was denied");
console.log(JSON.stringify({ conversation_id: "c1", status: "SUCCESS", response, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } }));
