# Open Counselor runner

Puts your subscriptions on councils. The runner drives the **official** CLIs
(`codex` for ChatGPT, `agy` for Antigravity) on an always-on machine and connects *outbound* to your
hub over a WebSocket. No open ports.

You don't configure it by hand: in the control panel, **Connections → Add a
server** gives you one command to paste on the machine. After that, signing in
and choosing models and efforts all happen in the panel. Step-by-step for a free
Oracle Cloud server: [`docs/runner-oracle.md`](../../docs/runner-oracle.md).

## What it does

- **Reports** each installed CLI to the hub: its version, whether it is signed
  in, and its models with the reasoning efforts each supports. For Codex that is
  the live catalog from `codex debug models`, which Codex refetches from OpenAI
  when it is over 5 minutes old, so a new model appears without spending a turn
  (Codex before 0.130 has no such command; the runner then reads
  `~/.codex/models_cache.json`). It re-checks every 10 minutes and right after a
  sign-in. OpenAI offers each Codex version only the models it supports, so a
  newly released model may need the server's Codex updated first: the panel
  says when it's behind, and the update command (`curl -fsSL <hub>/install.sh |
  sudo bash`) installs the latest.
- **Signs in from the panel.** When you tap *Sign in with ChatGPT*, the hub asks
  the runner to start `codex login --device-auth`; the runner sends back the
  sign-in link and one-time code, which the panel shows you. The hub only shows
  links on OpenAI's own domains. The login itself stays on the machine.
- **Answers turns.** Each turn names the CLI, model and effort. The runner
  starts the CLI in a fresh, empty temp folder with the prompt on stdin:
  `codex exec --sandbox read-only --ephemeral --model <m> --config model_reasoning_effort="<e>" --output-last-message <file> -`.
  It scrubs secrets from the answer, sends it back and deletes the folder.
- **Shows counselors the seeker's images.** Images that come with a turn are
  checked (PNG, JPEG, WebP or GIF by their bytes, within the hub's size limits),
  written into the turn's temp folder as `image-1.png`, ... and passed as
  `codex exec --image image-1.png,image-2.jpg ...`, as `@image-1.png`
  references in Gemini CLI's prompt, or to Antigravity by path (below). Runners before 0.3.0 ignore images; the
  case text still lists them, and counselors are told to say when they can't
  see one. Update the runner to show them.

**Antigravity (`agy`).** Google's successor to Gemini CLI. Install it for the
runner's user with `curl -fsSL <hub>/install.sh | sudo OC_ANTIGRAVITY=1 bash`
(later updates keep it current), then sign in once on the server, since `agy`
has no device-code sign-in the panel could relay:
`sudo -iu counselor /home/counselor/.local/bin/agy`, then
`sudo systemctl restart open-counselor-runner`. Its models (`agy models`) show
up in the panel; models whose name already ends in an effort (`gemini-4-hydrogen-high`) get no separate effort, others get low, medium and high. Each turn runs
`agy --mode plan --output-format json [--model m] [--effort e] -p "<case>"`
in an empty temp folder: `plan` mode reads files but needs approval for edits
and commands, which a headless run refuses, so it can only answer. The runner
logs what agy was refused (`antigravity: refused write_file, ...`). Runners
before 0.4.3 passed `--mode default`, which agy doesn't have: it fell back to
a mode that let the model write files in the temp folder. A case
too long for one argument goes in `case.md` there. `agy -p` has no way to
attach an image, so the prompt names the images by absolute path and lets the
model open them, and `case.md`, with its file viewer: the one tool it may use.
Runners before 0.4.2 told it to use no tools, so it couldn't see images.

Up to `OC_MAX_CONCURRENCY` turns run at once; each is killed after the hub's
timeout (about 4.5 minutes).

- **Reads public repositories for oversight inquiries** (0.5.0 and later). The
  hub sends `repo_snapshot` (a GitHub `owner/name` and a ref or commit); the
  runner downloads the tarball from `codeload.github.com` as a stream, within
  limits (60 MB compressed, 400 MB unpacked, 20,000 entries, 4 minutes), and
  scans each file in memory: lines that look like secrets are replaced whole,
  credential files and data files with credentials are withheld (key names
  only), secret-looking file names are hidden. Only the redacted copy is
  written, to `OC_REPO_CACHE` (default `~/.cache/open-counselor/repos`,
  mode 0700, the 10 newest snapshots kept). The hub gets a digest and later
  the files the committee asks for (`repo_files`), always at the pinned
  commit, each file cut past 2,000 lines or 40,000 characters with the number
  of lines left out (runner 0.5.0 cut at 600 lines without saying so). No CLI
  is run on the repository and none is pointed at the cache.
  Jobs run one at a time beside turns.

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
| `OC_CLIS` | `codex,gemini-cli,antigravity` | Which CLIs to offer if installed |
| `OC_AGY_BIN` | `~/.local/bin/agy`, else `agy` | Antigravity CLI path |
| `OC_CODEX_BIN` / `OC_GEMINI_BIN` | `codex` / `gemini` | CLI paths |
| `OC_REPO_CACHE` | `~/.cache/open-counselor/repos` | Redacted repository snapshots for oversight inquiries |
| `OC_GEMINI_MODEL` | CLI default | Model for `gemini-cli` (only accounts that still have Gemini CLI access) |

## Develop

```sh
npm test              # drivers, sign-in, turns, scrubbing (uses fake CLIs in test/fixtures)
npm run build         # dist/open-counselor-runner.mjs + release copy served by the hub
```

Run locally against a dev hub (`npm run dev:local` in `apps/hub`) with the fake
Codex; sign in from the panel and it "logs in" after `FAKE_LOGIN_DELAY_MS`:

```sh
HOME=$(mktemp -d) FAKE_LOGIN_DELAY_MS=5000 OC_HUB_URL=http://localhost:8787 OC_RUNNER_TOKEN=<token> \
OC_CLIS=codex OC_CODEX_BIN=$PWD/test/fixtures/fake-codex.mjs node dist/open-counselor-runner.mjs
```

Claude Code is not offered yet: Anthropic's terms for automated use of consumer
plans are being checked first (milestone M4).
