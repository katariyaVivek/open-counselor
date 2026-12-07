/**
 * One-command runner setup, served at /install.sh. The panel shows:
 *
 *   curl -fsSL <hub>/install.sh | sudo OC_RUNNER_TOKEN=<token> bash   (new server)
 *   curl -fsSL <hub>/install.sh | sudo bash                           (update)
 *
 * Idempotent: safe to run again; keeps the token and CLI logins. Contains no
 * secrets: the token comes from the command line.
 *
 * Nothing it installs as root floats: Node.js is a pinned release checked
 * against its published SHA-256, the CLIs are pinned npm versions, and the
 * runner must match the SHA-256 of the bundle this hub serves (rendered into
 * the script). Which CLIs to install is the owner's choice (OC_CLIS).
 */

/** Pinned versions. Bump deliberately, after trying the new release on a runner. */
export const NODE_VERSION = "22.23.5";
/** From https://nodejs.org/dist/v22.23.5/SHASUMS256.txt */
export const NODE_SHA256: Record<"x64" | "arm64", string> = {
  x64: "cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8",
  arm64: "2babb9eb5264860d540849f4b064a6fbdebcdc323657d9d382ce23d313fd5e09",
};
export const CODEX_VERSION = "0.174.0";
export const CLAUDE_CODE_VERSION = "2.1.337";

/** SHA-256 of the runner bundle, hex. */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function installScript(hubOrigin: string, runnerSha256: string): string {
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(hubOrigin) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(hubOrigin)) {
    throw new Error("bad hub origin");
  }
  if (!/^[0-9a-f]{64}$/.test(runnerSha256)) throw new Error("bad runner hash");
  return `#!/usr/bin/env bash
# Open Counselor runner setup (Ubuntu/Debian). Safe to run again to update.
#
# Choose the subscription CLIs to install with OC_CLIS (default: codex):
#   OC_CLIS=codex              ChatGPT via Codex
#   OC_CLIS=codex,claude-code  also Claude Code
#   OC_CLIS=claude-code        Claude Code only
#   OC_CLIS=none               just the runner
# Using a personal subscription this way is between you and its provider:
# check their terms first. Versions are pinned; override with
# OC_CODEX_VERSION / OC_CLAUDE_CODE_VERSION if you know you need another.
set -euo pipefail
HUB="${hubOrigin}"
RUNNER_SHA256="${runnerSha256}"
NODE_VERSION="${NODE_VERSION}"
CODEX_VERSION="\${OC_CODEX_VERSION:-${CODEX_VERSION}}"
CLAUDE_CODE_VERSION="\${OC_CLAUDE_CODE_VERSION:-${CLAUDE_CODE_VERSION}}"
# Tests run this against a scratch directory; on a server it is empty.
R="\${OC_TEST_ROOT:-}"
export DEBIAN_FRONTEND=noninteractive
say() { printf '\\n\\033[1m==> %s\\033[0m\\n' "$*"; }
die() { echo "$*" >&2; exit 1; }

if [ "$(id -u)" != 0 ]; then die "Run this with sudo (see the panel's command)."; fi
if ! command -v apt-get >/dev/null; then die "This setup supports Ubuntu/Debian (apt) only."; fi
ENV_FILE="$R/etc/open-counselor/runner.env"
if [ -z "\${OC_RUNNER_TOKEN:-}" ] && [ ! -f "$ENV_FILE" ]; then
  die "No runner token. Copy the full command from the panel: Connections > Add a server."
fi

# Which CLIs: this run's OC_CLIS, else what the server was set up with, else codex.
CLIS="\${OC_CLIS:-}"
if [ -z "$CLIS" ] && [ -f "$ENV_FILE" ]; then CLIS=$(sed -n 's/^OC_CLIS=//p' "$ENV_FILE" | tail -n1); fi
CLIS="\${CLIS:-codex}"
case ",$CLIS," in *[!a-z,-]*) die "OC_CLIS may list codex, claude-code or none, separated by commas." ;; esac
want() { case ",$CLIS," in *",$1,"*) return 0 ;; *) return 1 ;; esac; }

mem_kb=$(awk '/MemTotal/ {print $2}' /proc/meminfo)
if [ "$mem_kb" -lt 1800000 ] && [ -z "$(swapon --noheadings 2>/dev/null)" ]; then
  say "Adding 2 GB of swap (small machine)"
  [ -f /swapfile ] || fallocate -l 2G /swapfile
  chmod 600 /swapfile; mkswap /swapfile >/dev/null; swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

apt-get install -y curl xz-utils ca-certificates >/dev/null

NODE_DIR="$R/opt/open-counselor/node"
if [ "$("$NODE_DIR/bin/node" --version 2>/dev/null || true)" != "v$NODE_VERSION" ]; then
  case "$(uname -m)" in
    x86_64) NODE_ARCH=x64; NODE_SHA256="${NODE_SHA256.x64}" ;;
    aarch64|arm64) NODE_ARCH=arm64; NODE_SHA256="${NODE_SHA256.arm64}" ;;
    *) die "Unsupported CPU: $(uname -m) (x86_64 or arm64 only)." ;;
  esac
  say "Installing Node.js $NODE_VERSION (checked against its published SHA-256)"
  tmp=$(mktemp -d)
  curl -fsSLo "$tmp/node.tar.xz" "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$NODE_ARCH.tar.xz"
  echo "$NODE_SHA256  $tmp/node.tar.xz" | sha256sum -c --quiet - || die "Node.js download failed its checksum; nothing was installed."
  mkdir -p "$tmp/node" && tar -xJf "$tmp/node.tar.xz" -C "$tmp/node" --strip-components=1
  rm -rf "$NODE_DIR.old"; [ -d "$NODE_DIR" ] && mv "$NODE_DIR" "$NODE_DIR.old"
  mkdir -p "$R/opt/open-counselor" && mv "$tmp/node" "$NODE_DIR"
  rm -rf "$tmp" "$NODE_DIR.old"
fi
export PATH="$NODE_DIR/bin:$PATH"
NPM="$NODE_DIR/bin/npm"

if want codex; then
  say "Installing Codex CLI $CODEX_VERSION and its sandbox"
  apt-get install -y bubblewrap >/dev/null 2>&1 || echo "(bubblewrap unavailable; Codex will use its bundled copy)"
  "$NPM" install -g "@openai/codex@$CODEX_VERSION" --no-fund --no-audit >/dev/null
fi
if want claude-code; then
  say "Installing Claude Code $CLAUDE_CODE_VERSION"
  "$NPM" install -g "@anthropic-ai/claude-code@$CLAUDE_CODE_VERSION" --no-fund --no-audit >/dev/null
fi
# On everyone's PATH, ahead of any distro copies, so "sudo -iu counselor claude ..." finds these.
for bin in node npm npx codex claude; do
  if [ -x "$NODE_DIR/bin/$bin" ]; then mkdir -p "$R/usr/local/bin"; ln -sf "$NODE_DIR/bin/$bin" "$R/usr/local/bin/$bin"; fi
done

id counselor >/dev/null 2>&1 || useradd -m -s /bin/bash counselor
mkdir -p "$R/opt/open-counselor" "$R/etc/open-counselor"

say "Downloading the runner (checked against the hub's SHA-256)"
RUNNER="$R/opt/open-counselor/open-counselor-runner.mjs"
curl -fsSLo "$RUNNER.new" "$HUB/runner.mjs"
echo "$RUNNER_SHA256  $RUNNER.new" | sha256sum -c --quiet - \\
  || { rm -f "$RUNNER.new"; die "The runner download doesn't match this script's checksum; nothing was changed. Fetch install.sh again."; }
mv "$RUNNER.new" "$RUNNER"

if [ -n "\${OC_RUNNER_TOKEN:-}" ]; then
  umask 077
  printf 'OC_HUB_URL=%s\\nOC_RUNNER_TOKEN=%s\\nOC_MAX_CONCURRENCY=3\\n' "$HUB" "$OC_RUNNER_TOKEN" > "$ENV_FILE"
fi
# Settings older runners used; the panel manages these now.
sed -i '/^OC_CODEX_MODELS=/d;/^OC_COUNSELORS=/d;/^OC_CLIS=/d' "$ENV_FILE"
echo "OC_CLIS=$CLIS" >> "$ENV_FILE"
chmod 600 "$ENV_FILE"

mkdir -p "$R/etc/systemd/system"
cat > "$R/etc/systemd/system/open-counselor-runner.service" <<'UNIT'
[Unit]
Description=Open Counselor runner
After=network-online.target
Wants=network-online.target

[Service]
User=counselor
EnvironmentFile=/etc/open-counselor/runner.env
Environment=PATH=/opt/open-counselor/node/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/opt/open-counselor/node/bin/node /opt/open-counselor/open-counselor-runner.mjs
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable open-counselor-runner >/dev/null 2>&1
systemctl restart open-counselor-runner

say "Starting"
sleep 6
journalctl -u open-counselor-runner -n 8 --no-pager -o cat || true
next="In the panel, open Connections"
if want codex; then next="$next: sign in to ChatGPT there"; fi
if want claude-code; then next="$next. For Claude Code, sign in on this server: sudo -iu counselor claude auth login"; fi
say "Done. $next, then pick models under Council."
`;
}
