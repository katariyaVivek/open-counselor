import { codexAdapter, detectVersion, geminiCliAdapter, type Adapter } from "./adapters.js";
import { loadConfig, runnerSocketUrl } from "./config.js";
import { Runner, type ReadyAdapter } from "./runner.js";

async function main() {
  const config = loadConfig();
  const known: Record<string, Adapter> = {
    codex: codexAdapter(config.codexBin, config.codexModel),
    "gemini-cli": geminiCliAdapter(config.geminiBin, config.geminiModel),
  };

  const ready: ReadyAdapter[] = [];
  for (const id of config.counselors) {
    const adapter = known[id];
    if (!adapter) {
      console.warn(`unknown counselor "${id}" (known: ${Object.keys(known).join(", ")}); skipping`);
      continue;
    }
    const version = await detectVersion(adapter.bin);
    if (!version) {
      console.warn(`${id}: "${adapter.bin}" is not installed or not on PATH; skipping`);
      continue;
    }
    // "codex-cli 0.174.0" already names the tool; a bare "0.72.0" doesn't.
    const model = version.toLowerCase().includes(id.split("-")[0]) ? version : `${id} ${version}`;
    ready.push({ adapter, info: { id, model: model.slice(0, 100) } });
    console.log(`${id}: ${version}`);
  }
  if (!ready.length) throw new Error("no counselor CLIs are available on this machine");

  const runner = new Runner({
    socketUrl: runnerSocketUrl(config.hubUrl),
    token: config.token,
    adapters: ready,
    maxConcurrency: config.maxConcurrency,
  });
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
