# Open Counselor runner

Puts your subscriptions on councils. The runner drives the **official** CLIs
(`codex` for ChatGPT, `gemini` for Gemini) on a machine where you've logged in,
and connects *outbound* to your hub over a WebSocket. No open ports.

Setup guide for a free always-on server: [`docs/runner-oracle.md`](../../docs/runner-oracle.md).

## How a turn runs

1. The hub sends a turn (the case and instructions) for one counselor.
2. The runner starts that CLI in a fresh, empty temp folder with the prompt on stdin:
   - `codex exec --sandbox read-only --ephemeral --output-last-message <file> -`
   - `gemini --approval-mode plan --output-format json --prompt "..."`
3. It scrubs secrets from the answer, sends it back, and deletes the folder.

Up to `OC_MAX_CONCURRENCY` turns run at once; each is killed after the hub's
timeout (about 4.5 minutes).

## Safety

- CLIs never see the runner's settings: every `OC_*` variable is removed from
  their environment.
- Every string in the CLIs' login files (`~/.codex/auth.json`,
  `~/.gemini/oauth_creds.json`, ...) and the runner token are scrubbed from
  answers and errors before they leave the machine, so a prompt-injected case
  can't exfiltrate a login even if it tricks a CLI into reading one.
- The runner doesn't read or forward the CLIs' credentials for any other purpose.
- The connection survives restarts: a watchdog reconnects with backoff when a
  connection attempt stalls or the hub goes silent.

## Settings (environment variables)

| Variable | Default | |
|---|---|---|
| `OC_HUB_URL` | required | e.g. `https://open-counselor-hub.<you>.workers.dev` |
| `OC_RUNNER_TOKEN` | required | One of the tokens in the hub's `RUNNER_TOKENS` secret |
| `OC_COUNSELORS` | `codex,gemini-cli` | Which CLIs to offer; missing ones are skipped |
| `OC_MAX_CONCURRENCY` | `2` | Turns answered at the same time; set it to the number of Codex models so a council's turns don't queue |
| `OC_CODEX_MODELS` | Codex default model | Comma-separated `model[:effort]`, most capable first, e.g. `gpt-6.2-astra:high,gpt-6.2-sol:medium,gpt-6.2-luna:low`. Each entry is its own counselor (id `gpt-6.2-astra-high`); the first leads the default council and writes the synthesis. Effort is passed as `model_reasoning_effort` |
| `OC_CODEX_BIN` / `OC_GEMINI_BIN` | `codex` / `gemini` | CLI paths |
| `OC_GEMINI_MODEL` | CLI default | Model override |

## Develop

```sh
npm test              # adapters, scrubbing, config (uses fake CLIs in test/fixtures)
npm run build         # dist/open-counselor-runner.mjs + release copy served by the hub
```

Run locally against a dev hub with the fake CLIs:

```sh
OC_HUB_URL=http://localhost:8787 OC_RUNNER_TOKEN=<token> \
OC_CODEX_BIN=$PWD/test/fixtures/fake-codex.mjs OC_GEMINI_BIN=$PWD/test/fixtures/fake-gemini.mjs \
node dist/open-counselor-runner.mjs
```

Claude Code is not offered yet: Anthropic's terms for automated use of consumer
plans are being checked first (milestone M4).
