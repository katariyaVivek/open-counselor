# Open Counselor runner

Puts your subscriptions on councils. The runner drives the **official** CLIs
(`codex` for ChatGPT, and `claude` for Claude if you install it) on an always-on machine and connects *outbound* to your
hub over a WebSocket. No open ports.

You don't configure it by hand: in the control panel, **Connections → Add a
server** gives you one command to paste on the machine. After that, signing in
and choosing models and efforts all happen in the panel. Step-by-step for a free
Oracle Cloud server: [`docs/runner-oracle.md`](../../docs/runner-oracle.md).

## What it does

- **Reports** each installed CLI to the hub: its version, whether it is signed
  in, and its models with the reasoning efforts each supports (for Codex, from
  the catalog Codex caches in `~/.codex/models_cache.json`). It re-checks every
  10 minutes and right after a sign-in.
- **Signs in from the panel.** When you tap *Sign in with ChatGPT*, the hub asks
  the runner to start `codex login --device-auth`; the runner sends back the
  sign-in link and one-time code, which the panel shows you. The hub only shows
  links on OpenAI's own domains. The login itself stays on the machine.
- **Answers turns.** Each turn names the CLI, model and effort. The runner
  starts the CLI in a fresh, empty temp folder with the prompt on stdin:
  `codex exec --sandbox read-only --ephemeral --model <m> --config model_reasoning_effort="<e>" --output-last-message <file> -`.
  For Claude Code:
  `claude --print --output-format json --tools "" --strict-mcp-config --no-session-persistence --model <m> --effort <e>`
  (no tools, no MCP servers, nothing saved). Claude Code signs in on the
  machine (`sudo -iu counselor claude auth login`); its login isn't a device
  code the panel can relay.
  It scrubs secrets from the answer, sends it back and deletes the folder.

Up to `OC_MAX_CONCURRENCY` turns run at once; each is killed after the hub's
timeout (about 4.5 minutes).

## Safety

- CLIs never see the runner's settings: every `OC_*` variable is removed from
  their environment.
- Model and effort names are checked against a strict pattern on both the hub
  and the runner before they become CLI arguments (no shell is involved).
- Every string in the CLIs' login files (`~/.codex/auth.json`, ...) and the
  runner token are scrubbed from answers and errors before they leave the
  machine, so a prompt-injected case can't exfiltrate a login even if it tricks
  a CLI into reading one.
- The connection survives restarts: a watchdog reconnects with backoff when a
  connection attempt stalls or the hub goes silent.

## Settings (environment variables)

The setup command writes these to `/etc/open-counselor/runner.env`.

| Variable | Default | |
|---|---|---|
| `OC_HUB_URL` | required | e.g. `https://open-counselor-hub.<you>.workers.dev` |
| `OC_RUNNER_TOKEN` | required | A token from the panel (Connections → Add a server), or one in the hub's `RUNNER_TOKENS` secret |
| `OC_MAX_CONCURRENCY` | `3` | Turns answered at the same time |
| `OC_CLIS` | `codex,gemini-cli,claude-code` | Which CLIs to offer if installed. The setup command writes the ones you chose to install (default `codex`) |
| `OC_CODEX_BIN` / `OC_GEMINI_BIN` / `OC_CLAUDE_BIN` | `codex` / `gemini` / `claude` | CLI paths |
| `OC_GEMINI_MODEL` | CLI default | Model for `gemini-cli` (only accounts that still have Gemini CLI access) |

## Develop

```sh
npm test              # drivers, sign-in, turns, scrubbing (uses fake CLIs in test/fixtures)
npm run build         # dist/open-counselor-runner.mjs + release copy served by the hub
```

The hub serves `release/open-counselor-runner.mjs.txt` and pins its SHA-256 in
`install.sh`; a test fails if that file isn't what the source builds to, so
rebuild and commit it with every runner change.

Run locally against a dev hub (`npm run dev:local` in `apps/hub`) with the fake
Codex; sign in from the panel and it "logs in" after `FAKE_LOGIN_DELAY_MS`:

```sh
HOME=$(mktemp -d) FAKE_LOGIN_DELAY_MS=5000 OC_HUB_URL=http://localhost:8787 OC_RUNNER_TOKEN=<token> \
OC_CLIS=codex OC_CODEX_BIN=$PWD/test/fixtures/fake-codex.mjs node dist/open-counselor-runner.mjs
```

## Which subscriptions to use is your call

The runner can drive Codex and Claude Code. Whether running your personal
ChatGPT or Claude plan this way fits that provider's terms is between you and
the provider: check before you install one. The setup command installs Codex
by default and Claude Code only when you ask (`OC_CLIS`); API keys in the panel
are the alternative.
