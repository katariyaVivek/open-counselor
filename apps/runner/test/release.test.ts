import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

const here = import.meta.dirname;

describe("release bundle", () => {
  // The hub serves release/open-counselor-runner.mjs.txt to every runner it installs or updates,
  // and install.sh pins its hash. It must be exactly what the source builds to: run `npm run build`
  // in apps/runner after changing the runner and commit the result.
  it("is what the source builds to", async () => {
    const out = await build({
      entryPoints: [join(here, "../src/main.ts")],
      bundle: true,
      platform: "node",
      target: "node22",
      format: "esm",
      write: false,
      logLevel: "silent",
    });
    const built = out.outputFiles[0].text;
    const release = await readFile(join(here, "../release/open-counselor-runner.mjs.txt"), "utf8");
    expect(built === release, "release/open-counselor-runner.mjs.txt is stale: run `npm run build` in apps/runner").toBe(true);
  });
});
