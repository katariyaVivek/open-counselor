// A stand-in for wrangler: keeps a fake Cloudflare account in FAKE_WRANGLER_STATE
// and logs every call, so setup.mjs can be tested without a real account.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const file = process.env.FAKE_WRANGLER_STATE;
const state = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
state.d1 ??= [];
state.kv ??= [];
state.secrets ??= [];
state.calls ??= [];
const args = process.argv.slice(2);
state.calls.push(args.join(" "));
const save = () => writeFileSync(file, JSON.stringify(state, null, 2));
const out = (s) => process.stdout.write(`▲ [WARNING] Proxy environment variables detected.\n\n${s}\n`);
const flag = (name) => args[args.indexOf(name) + 1];
const id = (n) => (n.toString(16).repeat(32)).slice(0, 32);

const cmd = args.filter((a, i) => !a.startsWith("-") && !(args[i - 1] ?? "").match(/^--(config|secrets-file)$/)).join(" ");
let code = 0;
if (args[0] === "whoami") {
  if (!state.signedIn) out("You are not authenticated. Please run `wrangler login`.");
  else out(`┌──────┬──────┐\n${(state.accounts ?? [{ name: "Test Account", id: "a".repeat(32) }]).map((a) => `│ ${a.name} │ ${a.id} │`).join("\n")}\n└──────┴──────┘`);
} else if (cmd.startsWith("d1 list")) {
  out(JSON.stringify(state.d1, null, 2));
} else if (cmd.startsWith("d1 create")) {
  state.d1.push({ uuid: `db-${id(state.d1.length + 1)}`, name: args[2] });
  out("✅ Successfully created DB");
} else if (cmd.startsWith("kv namespace list")) {
  out(JSON.stringify(state.kv, null, 2));
} else if (cmd.startsWith("kv namespace create")) {
  state.kv.push({ id: id(state.kv.length + 7), title: args[3] });
  out("✨ Success!");
} else if (cmd.startsWith("d1 migrations apply")) {
  const config = readFileSync(flag("--config"), "utf8");
  if (!state.d1.some((d) => config.includes(d.uuid))) { out("✘ [ERROR] database not found"); code = 1; }
  else { state.migrated = true; out("✅ No migrations to apply!"); }
} else if (cmd.startsWith("d1 migrations list")) {
  out(state.migrated ? "✅ No migrations to apply!" : "Migrations to be applied:\n│ 0001_init.sql │\n│ 0002_config.sql │");
} else if (cmd.startsWith("secret list")) {
  if (!state.deployed) { out("✘ [ERROR] This Worker does not exist on your account. [code: 10007]"); code = 1; }
  else out(JSON.stringify(state.secrets.map((name) => ({ name, type: "secret_text" }))));
} else if (args[0] === "deploy") {
  if (state.failNextDeploy) { state.failNextDeploy = false; out("✘ [ERROR] A request to the Cloudflare API failed. [code: 10013]"); code = 1; }
  else {
    if (args.includes("--secrets-file")) {
      const secrets = JSON.parse(readFileSync(flag("--secrets-file"), "utf8"));
      for (const [k, v] of Object.entries(secrets)) {
        if (!/^[0-9a-f]{64}$/.test(v)) throw new Error(`weak secret for ${k}`);
        if (!state.secrets.includes(k)) state.secrets.push(k);
      }
      state.secretWrites = (state.secretWrites ?? []).concat(Object.keys(secrets));
    }
    state.deployed = true;
    out("Uploaded open-counselor-hub (1.00 sec)\nDeployed open-counselor-hub triggers (0.50 sec)\n  https://open-counselor-hub.test-sub.workers.dev\nCurrent Version ID: 123");
  }
} else if (args[0] === "login") {
  state.signedIn = true;
} else {
  out(`fake wrangler: unhandled ${args.join(" ")}`);
  code = 1;
}
save();
process.exitCode = code;
