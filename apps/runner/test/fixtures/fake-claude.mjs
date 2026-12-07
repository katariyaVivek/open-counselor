#!/usr/bin/env node
// Behaves like `claude --print --output-format json` and `claude auth status --json` for tests.
import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("2.1.0 (Claude Code, fake)"); process.exit(0); }
if (args[0] === "auth" && args[1] === "status") { console.log(JSON.stringify({ loggedIn: process.env.FAKE_CLAUDE_LOGGED_OUT ? false : true, authMethod: "claude.ai" })); process.exit(0); }
const prompt = readFileSync(0, "utf8");
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
if (prompt.includes("LIMIT")) { console.log(JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "usage limit reached" })); process.exit(1); }
const tools = opt("--tools");
const result = `claude answer (tools=${JSON.stringify(tools)}, mcp=${args.includes("--strict-mcp-config") ? "none" : "default"}, persist=${args.includes("--no-session-persistence") ? "no" : "yes"}, model=${opt("--model") ?? "default"}, effort=${opt("--effort") ?? "default"}, got ${prompt.length} chars)`;
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result }));
