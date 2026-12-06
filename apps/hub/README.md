# Open Counselor hub

The always-on part of Open Counselor: a Cloudflare Worker that agents call over
remote MCP to convene a council of AI models. Runs on Cloudflare's free plan.

- **MCP endpoint** at `/mcp` (bearer-token auth)
- **One Durable Object per council session**, so sessions survive restarts and resume
- **D1 ledger**: append-only records of cases, councils, opinions, syntheses, events
- **Control panel** at `/panel`: browse sessions and transcripts from a phone
- **Counselors**, chosen in the panel: subscription models through a server
  running the official CLI (ChatGPT via Codex, see
  [`docs/runner-oracle.md`](../../docs/runner-oracle.md)), and API models with
  a saved key (Gemini, OpenRouter, OpenAI, or any OpenAI-compatible API such as
  Groq, DeepSeek, Mistral or your own server) or Workers AI (no key). Each with
  its own reasoning effort.

## Tools

| Tool | What it does |
|---|---|
| `list_counselors` | Counselors that can sit right now, and which are in the default council |
| `convene` | Opens a council on a case (`title`, `problem`, `question`, optional `context`, `attempts`, `constraints`) in a `mode` (`advise`, `critique`, `hammer`). Waits up to `wait_seconds` (max 55) and returns opinions plus synthesis |
| `get_session` | Status, opinions, and synthesis of a session; can wait too |

A session: each counselor answers the case **independently and in parallel**,
then the first counselor in council order that answered writes a **synthesis** (consensus,
disagreements, unique insights, bottom line). If a counselor fails, the failure
is recorded and the council continues without it.

Likely secrets (API keys, tokens, private keys) are redacted from cases and
replies before they are sent to counselors or stored.

## Develop and test locally

From the repo root (npm 11 or later; with npm 10 use `npx npm@11 install`):

```sh
npm install
npm test                      # core + hub tests (hub tests run in the local Workers runtime)
```

Run the hub locally with mock counselors (no Cloudflare account needed):

```sh
cd apps/hub
cp .dev.vars.example .dev.vars          # then set a token in it
npx wrangler d1 migrations apply DB --local --env test
npm run dev:local                       # http://localhost:8787/mcp
```

## Deploy (Cloudflare free plan)

```sh
cd apps/hub
npx wrangler login                      # or set CLOUDFLARE_API_TOKEN

# 1. Create the ledger database; paste the printed database_id into wrangler.jsonc
npx wrangler d1 create open-counselor
npx wrangler d1 migrations apply DB --remote

# 2. Create a seeker token (one per agent if you like) and store it as a secret
openssl rand -hex 32
npx wrangler secret put SEEKER_TOKENS --env=""   # paste: {"<token>":"claude-code"}

# 3. Optional: add a Gemini counselor with a free Google AI Studio key
npx wrangler secret put GEMINI_API_KEY --env=""

# 4. Deploy
npm run deploy
```

The hub is then at `https://open-counselor-hub.<your-subdomain>.workers.dev`.
Check `GET /health`.

Counselor models are configured in `wrangler.jsonc` (`WORKERS_AI_MODELS`,
`GEMINI_MODEL`). Model catalogs change; adjust the ids there if one is retired.

## Connect an agent

Claude Code:

```sh
claude mcp add --transport http open-counselor \
  https://open-counselor-hub.<your-subdomain>.workers.dev/mcp \
  --header "Authorization: Bearer <token>"
```

Any MCP client that supports Streamable HTTP and custom headers works the same
way: URL `.../mcp`, header `Authorization: Bearer <token>`.

## Records

The ledger lives in D1 (`migrations/0001_init.sql`). Triggers reject every
`UPDATE` and `DELETE`, so history only grows; corrections are new rows in
`corrections`. Browse it with:

```sh
npx wrangler d1 execute DB --remote --command "SELECT * FROM cases ORDER BY created_at DESC LIMIT 10"
```

## Control panel

Owner-only, at `/panel`, built for a phone. Plain server-rendered forms, no
JavaScript.

- **Council:** every counselor you've set up, in order. For each one: its
  reasoning effort (from the efforts that model supports), whether it sits on
  the **default council**, its position (↑/↓; the top default counselor that
  answers writes the synthesis), and whether it's ready right now or why not
  (server offline, not signed in). **Add counselors** lists models from each
  connection: your subscription's models via a server, or a provider's models
  via an API key.
- **Connections:**
  - **Servers:** online servers and their CLIs. **Sign in with ChatGPT** runs
    the device sign-in on the server and shows you the link and code.
    **Add a server** creates a token and a one-line setup command
    (`/install.sh`).
  - **API keys:** Google Gemini (free AI Studio key), OpenRouter, OpenAI. Keys
    are checked, encrypted with `KEYS_SECRET` and stored in D1; only the last 4
    characters are shown. Workers AI needs no key.
  - **Custom providers:** any API that speaks the OpenAI chat format. Give it
    a name, its https base URL (the part before `/chat/completions`, e.g.
    `https://api.groq.com/openai/v1`) and a key if it needs one. Its models are
    listed from `/models` when it offers that; otherwise type model ids by hand.
    Effort is sent as `reasoning_effort` (low/medium/high), only if you pick one.
  - **Recent changes:** every settings change, recorded append-only (never key
    values).
- **Sessions:** every council with its synthesis, opinions, case and timeline.
- **Usage stats:** answers, errors and tokens per counselor.

<p>
  <img src="../../docs/screenshots/5-council.png" width="200" alt="Council: order, effort and default council">
  <img src="../../docs/screenshots/7-pick-models.png" width="200" alt="Picking models with reasoning effort">
  <img src="../../docs/screenshots/6-sign-in.png" width="200" alt="ChatGPT sign-in code shown in the panel">
  <img src="../../docs/screenshots/1-sessions-light.png" width="200" alt="Sessions list">
</p>

Secrets (set with `npx wrangler secret put <NAME> --env=""`):

| Secret | |
|---|---|
| `PANEL_TOKEN` | Panel login (32+ characters, e.g. `openssl rand -hex 32`). Rotating it logs every browser out |
| `KEYS_SECRET` | Encrypts saved API keys (32+ characters). Losing it means re-entering keys |
| `SEEKER_TOKENS` | JSON `{"<token>": "<agent name>"}` for MCP clients |
| `RUNNER_TOKENS` | Optional JSON `{"<token>": "<server name>"}`; servers added in the panel don't need it |

Log in by pasting the panel token; the hub sets a signed, HttpOnly,
`SameSite=Strict` cookie for 30 days. Forms only accept same-origin posts, and
a strict Content-Security-Policy blocks scripts entirely. Model output is
escaped and only a small markdown subset is rendered.
