import { antigravityDriver, codexDriver, geminiCliDriver, type CliDriver } from "./clis.js";
import { loadConfig, runnerSocketUrl } from "./config.js";
import { Runner } from "./runner.js";

async function main() {
  const config = loadConfig();
  const known: Record<string, () => CliDriver> = {
    codex: () => codexDriver(config.codexBin),
    "gemini-cli": () => geminiCliDriver(config.geminiBin, config.geminiModel),
    antigravity: () => antigravityDriver(config.agyBin),
  };
  const drivers: CliDriver[] = [];
  for (const name of config.clis) {
    if (known[name]) drivers.push(known[name]());
    else console.warn(`unknown CLI "${name}" (known: ${Object.keys(known).join(", ")}); skipping`);
  }

  const runner = new Runner({
    socketUrl: runnerSocketUrl(config.hubUrl),
    token: config.token,
    drivers,
    maxConcurrency: config.maxConcurrency,
  });
  await runner.refresh();
  for (const c of runner.report) {
    const login = c.loggedIn === false ? (c.cli === "antigravity" ? `not logged in (sign in on this server: sudo -iu counselor ${config.agyBin})` : "not logged in (sign in from the panel: Connections)") : c.loggedIn ? "logged in" : "login unknown";
    console.log(`${c.cli}: ${c.version}, ${login}, ${c.models.length} models${c.models.length ? `: ${c.models.map((m) => m.slug).join(", ")}` : ""}`);
  }
  if (!runner.report.length) console.warn("no supported CLI is installed yet; connecting anyway so the panel can show this runner");

  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      runner.stop();
      setTimeout(() => process.exit(0), 500).unref();
    });
  }
  runner.start();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
