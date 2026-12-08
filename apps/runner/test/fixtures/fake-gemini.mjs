#!/usr/bin/env node
// Behaves like `gemini --output-format json --prompt ...` for tests.
import { existsSync, readFileSync } from "node:fs";
if (process.argv.includes("--version")) { console.log("0.72.0-fake"); process.exit(0); }
const args = process.argv.slice(2);
const prompt = readFileSync(0, "utf8");
if (prompt.includes("QUOTA")) { console.log(JSON.stringify({ error: { message: "quota exceeded" } })); process.exit(0); }
console.log("Loaded cached credentials.");
const refs = (args[args.indexOf("--prompt") + 1] ?? "").match(/@\S+/g) ?? [];
const seen = refs.length ? `, files ${refs.map((r) => `${r}:${existsSync(r.slice(1)) ? "ok" : "missing"}`).join(" ")}` : "";
console.log(JSON.stringify({ response: `gemini answer (mode=${args[args.indexOf("--approval-mode") + 1]}, got ${prompt.length} chars${seen})`, stats: {} }));
