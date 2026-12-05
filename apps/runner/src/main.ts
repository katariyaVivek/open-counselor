import { codexAdapter, detectVersion, geminiCliAdapter, type Adapter } from "./adapters.js";
import { loadConfig, runnerSocketUrl } from "./config.js";
import { Runner, type ReadyAdapter } from "./runner.js";

async function main() {
  const config = loadConfig();
  const ready: ReadyAdapter[] = [];
  const versions = new Map<string, string | null>();
  const versionOf = async (bin: string) => {
    if (!versions.has(bin)) versions.set(bin, await detectVersion(bin));
    return versions.get(bin)!;
  };

  for (const name of config.counselors) {
    let entries: { adapter: Adapter; label?: string }[];
    if (name === "codex") {
      entries = config.codexModels.length
        ? config.codexModels.map((v) => ({
            adapter: codexAdapter(config.codexBin, v.model, v.effort, v.id),
            label: v.effort ? `${v.model} · ${v.effort}` : v.model,
          }))
        : [{ adapter: codexAdapter(config.codexBin) }];
    } else if (name === "gemini-cli") {
      entries = [{ adapter: geminiCliAdapter(config.geminiBin, config.geminiModel), label: config.geminiModel }];
    } else {
      console.warn(`unknown counselor "${name}" (known: codex, gemini-cli); skipping`);
      continue;
    }
    const version = await versionOf(entries[0].adapter.bin);
    if (!version) {
      console.warn(`${name}: "${entries[0].adapter.bin}" is not installed or not on PATH; skipping`);
      continue;
    }
    console.log(`${name}: ${version}`);
    // "codex-cli 0.174.0" already names the tool; a bare "0.72.0" doesn't.
    const tool = version.toLowerCase().includes(name.split("-")[0]) ? version : `${name} ${version}`;
    for (const { adapter, label } of entries) {
      const model = label ? `${label} (${tool})` : tool;
      ready.push({ adapter, info: { id: adapter.id, model: model.slice(0, 100) } });
      console.log(`  counselor ${adapter.id}: ${model}`);
    }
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
