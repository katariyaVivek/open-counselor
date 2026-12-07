// Runs the hub's /install.sh under bash against a scratch root, with the
// system commands (apt-get, curl, systemctl...) replaced by stubs, to check
// what it installs and that it refuses downloads that fail their checksums.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { CLAUDE_CODE_VERSION, CODEX_VERSION, installScript, NODE_VERSION, sha256Hex } from "../../apps/hub/src/install-script.ts";

const RUNNER = "// the runner bundle\nconsole.log('runner');\n";
const HUB = "http://localhost:8787";

let dir, root, stubs, log, files;

function stub(name, body) {
  const p = join(stubs, name);
  writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(p, 0o755);
}

/** A Node.js already at the pinned version, whose npm logs what it was asked to install. */
function pinnedNode() {
  const bin = join(root, "opt/open-counselor/node/bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "node"), `#!/usr/bin/env bash\n[ "$1" = --version ] && echo v${NODE_VERSION}\n`);
  writeFileSync(join(bin, "npm"), `#!/usr/bin/env bash\necho "npm $*" >> "${log}"\n`);
  chmodSync(join(bin, "node"), 0o755);
  chmodSync(join(bin, "npm"), 0o755);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "oc-install-"));
  root = join(dir, "root");
  stubs = join(dir, "bin");
  files = join(dir, "served");
  log = join(dir, "log");
  for (const d of [root, stubs, files]) mkdirSync(d, { recursive: true });
  writeFileSync(log, "");
  stub("id", `[ "$1" = -u ] && { echo 0; exit 0; }; exit 0`);
  for (const name of ["apt-get", "systemctl", "journalctl", "useradd", "sleep"]) stub(name, `echo "${name} $*" >> "${log}"`);
  stub("swapon", "echo /swapfile");
  // curl -fsSLo <out> <url>: serves files by the URL's last path segment.
  stub("curl", `out=""; url=""; while [ $# -gt 0 ]; do case "$1" in -*o) out="$2"; shift 2;; -*) shift;; *) url="$1"; shift;; esac; done
echo "curl $url" >> "${log}"
f="${files}/$(basename "$url")"; [ -f "$f" ] || exit 22; cp "$f" "$out"`);
  writeFileSync(join(files, "runner.mjs"), RUNNER);
});

async function install(env = {}, runner = RUNNER) {
  const script = installScript(HUB, await sha256Hex(runner));
  const r = spawnSync("bash", ["-s"], {
    input: script,
    env: { PATH: `${stubs}:/usr/bin:/bin`, OC_TEST_ROOT: root, ...env },
    encoding: "utf8",
  });
  return { code: r.status, out: r.stdout + r.stderr, log: readFileSync(log, "utf8") };
}

const envFile = () => readFileSync(join(root, "etc/open-counselor/runner.env"), "utf8");

describe("install.sh", () => {
  it("installs the pinned Codex and the hash-checked runner by default, and keeps the choice", async () => {
    pinnedNode();
    const r = await install({ OC_RUNNER_TOKEN: "ocr_0123456789abcdef0123" });
    expect(r.code, r.out).toBe(0);
    expect(r.log).toContain(`npm install -g @openai/codex@${CODEX_VERSION}`);
    expect(r.log).not.toContain("claude-code");
    expect(r.log).not.toContain("nodejs.org"); // already at the pinned version
    expect(readFileSync(join(root, "opt/open-counselor/open-counselor-runner.mjs"), "utf8")).toBe(RUNNER);
    expect(envFile()).toContain("OC_CLIS=codex\n");
    expect(readFileSync(join(root, "etc/systemd/system/open-counselor-runner.service"), "utf8")).toContain("ExecStart=/opt/open-counselor/node/bin/node");

    // An update without OC_CLIS keeps what the server was set up with.
    writeFileSync(log, "");
    const again = await install();
    expect(again.code, again.out).toBe(0);
    expect(again.log).toContain(`@openai/codex@${CODEX_VERSION}`);
    expect(envFile().match(/OC_CLIS=/g)).toHaveLength(1);
  });

  it("installs Claude Code only when the owner asks for it", async () => {
    pinnedNode();
    const r = await install({ OC_RUNNER_TOKEN: "ocr_0123456789abcdef0123", OC_CLIS: "claude-code" });
    expect(r.code, r.out).toBe(0);
    expect(r.log).toContain(`npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}`);
    expect(r.log).not.toContain("@openai/codex");
    expect(envFile()).toContain("OC_CLIS=claude-code\n");
    expect(r.out).toContain("sudo -iu counselor claude auth login");
  });

  it("refuses a runner that doesn't match the hash it was rendered with", async () => {
    pinnedNode();
    writeFileSync(join(files, "runner.mjs"), RUNNER + "// tampered\n");
    const r = await install({ OC_RUNNER_TOKEN: "ocr_0123456789abcdef0123" });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("doesn't match this script's checksum");
    expect(existsSync(join(root, "opt/open-counselor/open-counselor-runner.mjs"))).toBe(false);
    expect(existsSync(join(root, "opt/open-counselor/open-counselor-runner.mjs.new"))).toBe(false);
    expect(r.log).not.toContain("systemctl restart");
  });

  it("refuses a Node.js download that fails its published checksum", async () => {
    writeFileSync(join(files, `node-v${NODE_VERSION}-linux-x64.tar.xz`), "not node");
    writeFileSync(join(files, `node-v${NODE_VERSION}-linux-arm64.tar.xz`), "not node");
    const r = await install({ OC_RUNNER_TOKEN: "ocr_0123456789abcdef0123" });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("Node.js download failed its checksum");
    expect(existsSync(join(root, "opt/open-counselor/node"))).toBe(false);
    expect(r.log).not.toContain("npm install");
  });

  it("rejects an OC_CLIS it can't parse", async () => {
    pinnedNode();
    const r = await install({ OC_RUNNER_TOKEN: "ocr_0123456789abcdef0123", OC_CLIS: "codex;rm -rf /" });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("OC_CLIS may list");
  });
});
