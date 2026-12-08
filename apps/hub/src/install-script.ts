/**
 * One-command runner setup, served at /install.sh. The panel shows:
 *
 *   curl -fsSL <hub>/install.sh | sudo OC_RUNNER_TOKEN=<token> bash   (new server)
 *   curl -fsSL <hub>/install.sh | sudo bash                           (update)
 *   curl -fsSL <hub>/install.sh | sudo OC_ANTIGRAVITY=1 bash          (also install Antigravity CLI)
 *
 * Idempotent: safe to run again; keeps the token and CLI logins. Contains no
 * secrets: the token comes from the command line.
 */
export function installScript(hubOrigin: string): string {
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(hubOrigin) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(hubOrigin)) {
    throw new Error("bad hub origin");
  }
  return `#!/usr/bin/env bash
# Open Counselor runner setup (Ubuntu/Debian). Safe to run again to update.
set -euo pipefail
HUB="${hubOrigin}"
export DEBIAN_FRONTEND=noninteractive
say() { printf '\\n\\033[1m==> %s\\033[0m\\n' "$*"; }

if [ "$(id -u)" != 0 ]; then echo "Run this with sudo (see the panel's command)." >&2; exit 1; fi
if ! command -v apt-get >/dev/null; then echo "This setup supports Ubuntu/Debian (apt) only." >&2; exit 1; fi
ENV_FILE=/etc/open-counselor/runner.env
if [ -z "\${OC_RUNNER_TOKEN:-}" ] && [ ! -f "$ENV_FILE" ]; then
  echo "No runner token. Copy the full command from the panel: Connections > Add a server." >&2; exit 1
fi

mem_kb=$(awk '/MemTotal/ {print $2}' /proc/meminfo)
if [ "$mem_kb" -lt 1800000 ] && [ -z "$(swapon --noheadings 2>/dev/null)" ]; then
  say "Adding 2 GB of swap (small machine)"
  [ -f /swapfile ] || fallocate -l 2G /swapfile
  chmod 600 /swapfile; mkswap /swapfile >/dev/null; swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

node_major=0
command -v node >/dev/null && node_major=$(node -p 'process.versions.node.split(".")[0]')
if [ "$node_major" -lt 22 ]; then
  say "Installing Node.js 22"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y nodejs >/dev/null
fi

say "Installing Codex CLI and its sandbox"
apt-get install -y bubblewrap >/dev/null 2>&1 || echo "(bubblewrap unavailable; Codex will use its bundled copy)"
npm install -g @openai/codex@latest --no-fund --no-audit >/dev/null

id counselor >/dev/null 2>&1 || useradd -m -s /bin/bash counselor
mkdir -p /opt/open-counselor /etc/open-counselor

# Antigravity CLI (agy) for the runner's user: on request, and kept up to date once installed.
AGY=/home/counselor/.local/bin/agy
if [ "\${OC_ANTIGRAVITY:-}" = 1 ] || [ -x "$AGY" ]; then
  say "Installing Antigravity CLI for the runner's user"
  sudo -iu counselor bash -c 'curl -fsSL https://antigravity.google/cli/install.sh | bash' >/dev/null \
    || echo "(Antigravity CLI install failed; the runner carries on without it)"
fi

say "Downloading the runner"
curl -fsSLo /opt/open-counselor/open-counselor-runner.mjs.new "$HUB/runner.mjs"
mv /opt/open-counselor/open-counselor-runner.mjs.new /opt/open-counselor/open-counselor-runner.mjs

if [ -n "\${OC_RUNNER_TOKEN:-}" ]; then
  umask 077
  printf 'OC_HUB_URL=%s\\nOC_RUNNER_TOKEN=%s\\nOC_MAX_CONCURRENCY=3\\n' "$HUB" "$OC_RUNNER_TOKEN" > "$ENV_FILE"
fi
# Settings older runners used; the panel manages these now.
sed -i '/^OC_CODEX_MODELS=/d;/^OC_COUNSELORS=/d' "$ENV_FILE"
chmod 600 "$ENV_FILE"

cat > /etc/systemd/system/open-counselor-runner.service <<'UNIT'
[Unit]
Description=Open Counselor runner
After=network-online.target
Wants=network-online.target

[Service]
User=counselor
EnvironmentFile=/etc/open-counselor/runner.env
ExecStart=/usr/bin/node /opt/open-counselor/open-counselor-runner.mjs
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
say "Done. In the panel, open Connections: sign in to ChatGPT there, then pick models under Council."
if [ -x "$AGY" ]; then
  echo "Antigravity: sign in once on this server with: sudo -iu counselor $AGY   then: sudo systemctl restart open-counselor-runner"
fi
`;
}
