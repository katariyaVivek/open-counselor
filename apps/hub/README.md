# Open Counselor hub

The always-on part of Open Counselor: a Cloudflare Worker that agents call over
remote MCP to convene a council of AI models. Runs on Cloudflare's free plan.

- **MCP endpoint** at `/mcp` (bearer-token auth)
- **One Durable Object per council session**, so sessions survive restarts and resume
- **D1 ledger**: append-only records of cases, councils, opinions, syntheses, events
- **Control panel** at `/panel`: browse sessions and transcripts from a phone
- **Counselors**: subscription CLIs through runners (Codex today, see
  [`docs/runner-oracle.md`](../../docs/runner-oracle.md)), Gemini via a
  free-tier API key, and optionally Workers AI models (free daily allocation;
  off by default, set `WORKERS_AI_MODELS` to turn them on).

## Tools

| Tool | What it does |
|---|---|
| `list_counselors` | Counselors this hub can call right now |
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

Owner-only, read-only views of the ledger at `/panel`, built for a phone:

- **Sessions**: every council, newest first, with status, mode, seeker, answers,
  errors, and tokens; search across case text; running sessions refresh themselves
- **Session**: synthesis, each counselor's opinion (or failure), the case brief,
  redaction notes, decisions/outcomes, and the event timeline
- **Counselors**: sessions, answers, errors, and tokens per counselor, plus who
  is available right now

<p>
  <img src="../../docs/screenshots/1-sessions-light.png" width="240" alt="Sessions list">
  <img src="../../docs/screenshots/2-session-dark.png" width="240" alt="Session detail, dark mode">
  <img src="../../docs/screenshots/4-counselors.png" width="240" alt="Counselor stats">
</p>

Log in by pasting the panel token; the hub sets a signed, HttpOnly, `SameSite=Strict`
cookie for 30 days. Rotating the token logs every browser out. Set it with:

```sh
openssl rand -hex 32
npx wrangler secret put PANEL_TOKEN --env=""
```

Pages are server-rendered with no JavaScript; model output is escaped and only
a small markdown subset is rendered. A strict Content-Security-Policy blocks
scripts entirely.
