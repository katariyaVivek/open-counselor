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
| `convene` | Opens a council on a case (`kind`, `title`, `problem`, `question`, optional `context`, `evidence`, `attempts`, `constraints`, `pack` with code and images) in a `mode` (`advise`, `critique`, `hammer`). Waits up to `wait_seconds` (max 55) and returns opinions plus synthesis. If the council is still working, the answer has `progress` and `next_call` (the exact `get_session` call to make) |
| `get_session` | Status, opinions, synthesis and recorded outcomes of a session (latest round first, every round in `rounds`). With `wait_seconds` (max 55) it returns as soon as a running council finishes, so seekers don't need to sleep between polls |
| `follow_up` | Another round with the same council once it has answered: `evidence` (what counselors asked for, verbatim), `notes`, an optional sharper `question`, more code or images in `pack`, optionally only some `counselors`. Up to 2 follow-ups per session |
| `search_records` | Past sessions matching `query` (words, or "quoted phrases"), optionally only a `kind` or a latest-outcome `verdict`; best match first, each with its bottom line and latest outcome. No query lists recent sessions |
| `record_outcome` | Records what the seeker decided and how it turned out: `followed` (yes/partly/no), `verdict` (helped/partly/no_help/misleading), `outcome` (what happened and how it's known), optional `decision` and `credit` (counselors whose advice proved right). Call again if the story changes; every record is kept |
| `open_hearing` | Opens an oversight hearing with an `opening` statement (200+ characters) and optional `pack`. Pass `subpoena_id` to answer a subpoena (the owner set the project and scope; a subpoena drafted from a repository also has numbered questions, answered in `answers`), or `project` and `scope` to petition for a hearing on your own work. One hearing per agent at a time; the default council sits as the committee |
| `get_hearing` | A hearing's state: while it awaits testimony, the chair's summary of concerns and the numbered questions (with `next_call`); once reported, the report, findings (`F12`...), each member's vote and the sanction's status. `wait_seconds` waits while the committee deliberates. No `hearing_id`: the agent's subpoenas, hearings, open findings and sanctions |
| `testify` | Answers questions from the last round: each `{question: "Q3", disposition: answered/unavailable/disputed/declined, answer, evidence}`, plus `statement` and `pack`. Left-out questions are recorded as unanswered. `rest: true` makes it the last testimony; the third round always is |
| `report_compliance` | `finding` (`F12`) and `remediation` (what changed and how it was verified). The owner closes or reopens the finding |

Every tool answer starts with an **[Oversight]** notice while the agent has an
outstanding subpoena, a sanction (proposed or in force) or open findings, and
carries the same in `structuredContent.oversight`. The first such answer marks
the subpoena served.

A session: each counselor answers the case **independently and in parallel**,
then the first counselor in council order that answered writes a **synthesis** (consensus,
disagreements, unique insights, bottom line). The default council sits in the
order you set in the panel, or, with **Seating: shuffled**, in a new random
order for each council, so the synthesis writer rotates. If a counselor fails,
the failure is recorded and the council continues without it.

Likely secrets (API keys, tokens, private keys) are redacted from cases and
replies before they are sent to counselors or stored.

**A minimum bar for cases.** A council can only be as good as its case, so
thin cases are sent back to the seeker, with what's missing, before any
counselor is called. Every case has a `kind`:

| Kind | For | Must include |
|---|---|---|
| `bug` | Something is broken | `attempts` (what was tried) and `evidence` (the exact error, failing test output or logs) |
| `decision` | Choosing a plan or between options | `constraints` |
| `review` | Judging code, a design or a plan | `context` with the actual thing under review (200+ characters) |

All cases need a real `problem` (80+ characters) and a specific `question`.
A sent-back case lists every issue at once, with `structuredContent.issues`
(`field` and `message` each) and a fill-in `template` for its kind (placeholders
only; the hub never invents facts). Secrets found in a sent-back case are
reported too, and nothing from it is shared or stored.

**Case packs: the council sees the code.** A seeker can share the code it's
looking at in `pack`, so counselors judge the same code instead of a summary:

```json
"pack": {
  "repo": "owner/name", "commit": "abc1234",
  "excerpts": [{ "path": "src/cache.ts", "start_line": 40, "content": "<the exact lines>", "why": "hot read path" }],
  "diff": "<git diff of uncommitted changes>",
  "notes": "untracked bench script not included"
}
```

- **Checked before anything is shared.** Likely credentials, and credential
  files such as `.env` or `*.pem`, get the whole case sent back with where they
  are (`src/config.ts:8 (assigned-secret)`). Packs are rejected, not redacted,
  so nothing is shared by accident.
- **Limits:** 30 excerpts of up to 400 lines, a 60k-character diff, 100k
  characters in all.
- **Not kept.** The code lives in the session's Durable Object while the
  council runs and for 24 hours after its last round (so a follow-up can show
  it again), then it's deleted. The ledger keeps a manifest (paths, line
  ranges, sizes, SHA-256) so the record shows what each counselor saw and a
  copy can be verified later. The session page lists it.
- **Grounded answers.** Counselors see numbered lines wrapped as data, cite
  claims as `path:line`, and end with what missing evidence would change their
  mind; the synthesis merges those into **Evidence to fetch**, so the seeker
  can fetch it once for everyone.

**Media: the council sees what the seeker sees.** When the problem is visual
(a broken layout, an error dialog, a chart, an architecture diagram), the
seeker attaches images in `pack.media`, in `convene`, `follow_up`,
`open_hearing` and `testify`:

```json
"pack": {
  "media": [
    { "name": "safari-blank.png", "data": "<base64 or a data: URL>", "caption": "what Safari shows after login" },
    { "url": "https://ci.example.com/artifacts/screen.png", "caption": "the CI screenshot" }
  ]
}
```

- **Data or URL.** Base64 costs the seeker about 4 characters per 3 bytes,
  and one MCP call can carry at most 4 MB (about 3 MB of images inline; a
  bigger call gets a clear "too large" error). A URL is cheaper for big
  images: the hub fetches it once over https. The record keeps the URL
  without its query string (which often holds a signature).
- **Checked like code.** PNG, JPEG, WebP or GIF, checked by their bytes, not
  their claimed type; up to 6 images, 2 MB each, 5 MB in all. Names and
  captions are scanned for credentials; the pixels aren't, so seekers crop
  out anything secret.
- **Native image input.** Gemini, OpenAI-compatible APIs (OpenAI,
  OpenRouter, custom) and Workers AI vision models get the images as image
  input; on a runner, Codex gets them with `--image`, Gemini CLI as `@file`
  references, and Antigravity as file paths it opens with its file viewer. Every counselor (and the moderator) also gets a list of the
  images by name and caption, and cites them by name.
- **Text-only models.** If a model refuses a request with images, it's asked
  again without them and told what it couldn't see, so it says so instead of
  guessing. The session records a `media_skipped` event.
- **Not kept,** like code: the images live with the session for 24 hours after
  its last round, so a follow-up still shows them; the ledger keeps name, type,
  size, SHA-256 and caption. A follow-up round shows counselors every image
  from earlier rounds that's still held, plus the new ones.

**Follow-up rounds.** Counselors often can't settle a question without
something only the seeker can get: a stack trace, the failing request's
headers, a test run. In the replay test that was most of what they asked for
([results](../../docs/replay/results.md)). So once a council has answered,
the seeker can fetch what the synthesis lists under **Evidence to fetch** and
call `follow_up`. Each counselor then sees the case, the last synthesis, its
own last answer and everything brought back, and starts with what the new
evidence settles. The new synthesis has **What the evidence settled**,
**Updated consensus**, **Still open**, **Evidence to fetch** and a
**Bottom line**.

- A follow-up must bring something new (evidence, code, or notes saying what
  was found or why it can't be fetched); empty ones are sent back.
- Same checks as `convene`: redaction, and packs with credentials sent back.
- One follow-up at a time, only after the last round finished, and at most two
  per session; after that, convene a new case with what was learned.
- Recorded in `follow_ups` (append-only, one row per round, code as a manifest
  only). The session page shows every round, latest first.

**Memory: search past sessions.** `search_records` lets a seeker check
whether something came up before, and how that counsel held up, before
convening again. It matches the case, syntheses, opinions, follow-ups,
decisions and outcomes. Ranking: sessions matching more terms come first, then
matches in the title (strongest), syntheses and outcomes, then the case and
follow-ups, then opinions; newest breaks ties. `verdict: "misleading"` finds
counsel that went wrong. The panel's search box uses the same matching (every
term must match). It's plain `LIKE` over indexed lookups: fine at one owner's
scale, and unlike SQLite full-text tables it keeps the database exportable.

**Outcomes.** Each answer reminds the seeker to call `record_outcome` once it
knows how things went; the owner can also record one on the session page.
Sessions show the latest verdict, and **Usage stats** counts how often each
counselor's advice was credited. Outcomes are append-only: a later record adds
to the story ("two weeks later it regressed") instead of replacing it.

## Develop and test locally

From the repo root (npm 11 or later; with npm 10 use `npx npm@11 install`):

```sh
npm install
npm test                      # core + hub tests (hub tests run in the local Workers runtime)
```

Run the hub locally with mock counselors (no Cloudflare account needed):

```sh
cd apps/hub
cp .dev.vars.example .dev.vars          # then set the tokens in it
npx wrangler d1 migrations apply DB --local --env test
npm run dev:local                       # http://localhost:8787/mcp
```

Connect a client to `http://localhost:8787/mcp` (it signs in with your
`PANEL_TOKEN`), or create a token at `http://localhost:8787/panel/connections`.

## Deploy (Cloudflare free plan)

From the repo root, one command:

```sh
npm run setup
```

It installs dependencies if needed, opens Cloudflare's sign-in page (or uses
`CLOUDFLARE_API_TOKEN`), then:

1. finds or creates the D1 ledger database (`open-counselor`) and the OAuth KV
   namespace, and writes their ids to `apps/hub/wrangler.local.jsonc`
   (gitignored; the committed `wrangler.jsonc` keeps placeholders);
2. applies database migrations;
3. deploys, creating `PANEL_TOKEN` and `KEYS_SECRET` only if they don't exist;
4. prints the panel and MCP URLs, and a new panel token once (save it).

Run it again any time to redeploy (`npm run deploy` does the same). Every step
checks what's already there, so a run that stopped halfway carries on, and
existing secrets are never rotated. A hub set up with the old manual steps is
adopted as is (it finds `open-counselor` and `OAUTH_KV` by name).

| Option | |
|---|---|
| `npm run setup -- --dry-run` | Show what it would do; only reads your account, changes nothing |
| `npm run setup -- --rotate-panel-token` | New panel token (logs every browser out), e.g. if you lost it |

If your login sees several Cloudflare accounts, set `CLOUDFLARE_ACCOUNT_ID`.
A brand-new account may first need a workers.dev subdomain: open **Workers &
Pages** in the dashboard once.

<details><summary>By hand, without the script</summary>

```sh
cd apps/hub
npx wrangler login
npx wrangler d1 create open-counselor            # note the database_id
npx wrangler kv namespace create open-counselor-oauth   # note the id
cp wrangler.jsonc wrangler.local.jsonc           # put both ids in this copy
npx wrangler d1 migrations apply DB --remote --config wrangler.local.jsonc --env=""
npx wrangler secret put PANEL_TOKEN --config wrangler.local.jsonc --env=""   # openssl rand -hex 32
npx wrangler secret put KEYS_SECRET --config wrangler.local.jsonc --env=""
npx wrangler deploy --config wrangler.local.jsonc --env=""
```

</details>

The hub is then at `https://open-counselor-hub.<your-subdomain>.workers.dev`.
Check `GET /health`, open `/panel` and follow **Get started**.

Counselors are picked in the panel (**Council → Add counselors**), from each
provider's live model list. The optional built-in ones in `wrangler.jsonc`
(`WORKERS_AI_MODELS`, `GEMINI_MODEL`, which defaults to the
`gemini-flash-latest` alias) are the only model ids kept in config; adjust them
there if one is retired, then run `npm run setup` again.

## Connect an agent

**By URL (recommended).** The hub is an OAuth-protected MCP server, so most AI
apps add it like any other connector. Give the app this URL:

```
https://open-counselor-hub.<your-subdomain>.workers.dev/mcp
```

The app opens your hub in a browser. Sign in with your panel token, check which
app is asking and where it sends you back to, choose the agent name it will use,
and press **Allow**. There's nothing to copy and no token to keep.

| App | Where |
|---|---|
| Claude (web, desktop, mobile) | Settings → Connectors → **Add custom connector**. Connectors added here also reach new Claude Code on the web (cloud) sessions. |
| Claude Code (CLI) | `claude mcp add --transport http open-counselor <url>`, then `/mcp` to sign in |
| ChatGPT | Add a custom MCP server/app with the URL (Developer mode, under Settings → Apps; where your plan offers it) |
| Codex CLI | `codex mcp add open-counselor --url <url>`, then `codex mcp login open-counselor` |
| Antigravity | In its MCP config: `"open-counselor": { "serverUrl": "<url>" }` |

Each connected app appears in the panel under **Connections → Agents**, with
its own daily count, the same limits and pause switch, and a **Disconnect**
button that revokes its access at once. Apps register themselves (Dynamic
Client Registration, or a Client ID Metadata Document, which shows the app's
verified domain on the consent page); at most 25 new registrations a day are
accepted. Access tokens last an hour and are refreshed by the app; a connection
unused for 90 days has to sign in again.

**With a token (scripts, CI, clients without OAuth).** Create one in the panel
(**Connections → Agents → Create a token instead**). It's shown once, with the
command for Claude Code:

```sh
claude mcp add --transport http open-counselor \
  https://open-counselor-hub.<your-subdomain>.workers.dev/mcp \
  --header "Authorization: Bearer <token>"
```

Any MCP client that supports Streamable HTTP and custom headers works the same
way.

Give each agent its own name: it's recorded on every case it opens, it has its
own daily count, and revoking it cuts off only that agent. Only a hash of each
token is stored.

## Limits and the pause switch

Your subscriptions and free tiers are the real budget, so the hub stops a
runaway agent before it uses them up. In the panel, **Connections → Daily
limits**:

| Limit | Default | Counts |
|---|---|---|
| Rounds per agent per day | 30 | Each `convene` and each `follow_up` by that agent |
| Rounds per day, all agents | 60 | The same, across agents |
| API tokens per day | none | Tokens reported by API counselors (useful with a paid key). Subscription (Codex) turns don't report tokens |

Days are UTC. Limits are checked when a round starts: a round already running
finishes, and the agent gets a clear refusal with when the count resets. Two
rounds racing at the limit can both start; it's a guard, not an invoice.

**Pause all councils** refuses every new round and stops running sessions at
their next step (a follow-up round that's stopped leaves earlier rounds
standing). The Sessions page shows the pause and today's usage. Every change
is in **Recent changes**.

## Oversight

A hearing is a council session (same ledger, same counselors) with its own
records: `subpoenas`, `hearings`, `hearing_questions`, `testimony`,
`hearing_reports`, `findings` and `sanctions`, with status changes as event
rows (`migrations/0010_oversight.sql`).

Rounds: (1) the committee reads the opening statement and asks questions, the
chair consolidates them (at most 10) and the hub numbers them; (2) and (3) the
witness testifies and the committee assesses it and asks follow-ups. The last
round (round 3, or earlier if the witness rests or the committee asks nothing
more) ends with each member's findings and `Sanction vote:` line and the
chair's report. If the chair fails, the members' own questions or findings are
used.

The vote: every seated member counts, voted or not. A sanction needs a strict
majority of the seated committee voting for it or something stronger, and the
proposal is the strongest level such a majority supports; too few valid votes
is inconclusive. A proposal is enforced only after the owner confirms it:

| Sanction | Effect once confirmed |
|---|---|
| warning | On the agent's record and in its notices; restricts nothing |
| restrict | At most 5 council rounds a day (or its usual limit, if lower) |
| suspend | `convene` and `follow_up` refused; it can still open hearings it's subpoenaed to, testify, and report compliance |

While a subpoena is outstanding (not cancelled, and its hearing has neither
reported nor failed), `convene`, `follow_up` and petitions are refused. The
strongest confirmed sanction applies; lifting one leaves any others in force.
Deadlines only mark a subpoena overdue in the panel. Nothing is automatic
beyond the refusals above: no contempt, no automatic suspension or lifting.

### Subpoenas drafted from a repository (inquiries)

With a public GitHub link in the subpoena form, the committee examines the
code first and drafts the subpoena; nothing reaches the agent until the owner
serves it. An inquiry is a council session with its own records, `inquiries`
and `inquiry_events` (`migrations/0011_inquiries.sql`):

1. **Snapshot.** The hub asks a runner (0.5.0 or later) for the repository.
   The runner downloads `codeload.github.com/<owner>/<name>/tar.gz/<ref>` and
   reads it as a stream (at most 60 MB compressed, 400 MB unpacked, 20,000
   entries), takes the commit from the archive, and scans every text file
   before anything leaves the machine. It sends a digest (summary, file tree,
   the most relevant files in full, about 90k characters, the owner's concerns
   putting matching files first), the list of readable paths, and a summary of
   what it hid: `path:line` and kind of every hidden line, and the withheld
   files. The hub hashes the digest itself and records the summary.
2. **Survey** (round 1): every member reads the same digest and names the
   files it needs. The hub fetches up to 40 of them (about 120k characters),
   most requested first, from the same commit.
3. **Review** (round 2): members propose questions that cite the code
   (`path:line`) and name the evidence the witness must produce.
4. **Draft:** the chair merges them into a scope and at most 10 questions,
   attributed to the members who proposed them; the hub numbers them.

The owner reads the draft in the panel, can change the agent, edit the scope,
untick questions and set a deadline, then **Serve**s it (or **Discard**s it). The subpoena
records the repository, the commit and the questions. The witness reads them
with `get_hearing` (no arguments) and answers them in `open_hearing`'s
`answers` alongside its opening statement. The hearing's committee reads the
same digest and files at the same commit (cited files first), so it can check
the testimony against the code; its own questions are numbered after the
subpoena's.

**Secrets.** Scanning is on the runner and best effort, failing closed: a
line that looks like a credential is replaced whole by
`[REDACTED line: <kinds>]` (line numbers stay), credential files (`.env`,
keys, `kubeconfig`, ...) are withheld with only their key names shown, data and
config files with a high-confidence hit and notebooks, logs and HAR files with
any hit are withheld whole, and a file whose name looks like a secret is
listed as `[file name withheld]`. Counselors are told that only
high-confidence kinds (named key formats, private keys) almost certainly mark
a credential. The panel lists every hidden location, never a value: the
repository is public, so a real credential listed there is already exposed and
should be rotated. Only the tree at that commit is read: not git history,
submodules, LFS content or non-UTF-8 files. Windows package names
(`App_1.2.3.0_x64__8wekyb3d8bbwe`) look random but are exempt. A file longer
than 2,000 lines or 40,000 characters is cut at a line end, and the committee
is told which lines it didn't see.

## Records

The ledger lives in D1 (`migrations/0001_init.sql`, later migrations add
outcomes, case manifests and follow-ups). Triggers reject every
`UPDATE` and `DELETE`, so history only grows; corrections are new rows in
`corrections`. Browse it with:

```sh
npx wrangler d1 execute DB --remote --command "SELECT * FROM cases ORDER BY created_at DESC LIMIT 10"
```

## Control panel

Owner-only, at `/panel`, built for a phone. Plain server-rendered forms; the
one script is the Council page's drag-to-reorder, served by the hub itself
(the page's CSP allows only `script-src 'self'`), and the page works without it.

- **Council:** every counselor you've set up, in order. For each one: its
  reasoning effort (from the efforts that model supports), whether it sits on
  the **default council**, its seat (press and hold a card, or just drag it
  with a mouse, and drop it in a new seat; the order saves when you let go,
  and the ⠿ handle also moves it with the arrow keys. Without JavaScript, ↑/↓
  and **Move** do the same. The top default counselor that answers writes the
  synthesis), and whether it's ready right now or why not
  (server offline, not signed in). **Seating** keeps that order, or shuffles
  the default council for each council (past 5 defaults, a random 5 sit), so
  no one model always has the last word. **Add counselors** lists models from each
  connection as the provider reports them today: your subscription's models via
  a server (Codex's live catalog, `agy models`), a provider's models via an API
  key, Workers AI's from Cloudflare's catalog. Nothing is hard-coded, so a new
  model shows up when the provider offers it. For one a list doesn't show yet,
  **Type a model id** (and, if you like, an effort) on any source. A server's
  Codex only sees the models its version supports; the panel says when it's
  behind and gives the update command.
- **Connections:**
  - **Agents:** a token per agent, shown once with its setup command; rounds
    today, last used, revoke.
  - **Daily limits:** rounds per agent and in total, API tokens, and the pause
    switch.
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
- **Oversight:** issue a subpoena (agent, project, scope, optional deadline;
  or a public GitHub repository, for the committee to examine and draft the
  subpoena: review the draft, the hidden secrets' locations and the questions,
  then serve or discard it),
  cancel one, decide on proposed sanctions (**Confirm and enforce** or
  **Reject**), lift sanctions in force, and close or reopen findings (with the
  agent's reported remediation). Each hearing has its own page: scope, opening
  statement, every question with the witness's disposition and answer, the
  chair's summaries, members' answers, the report, votes and findings.
- **Sessions:** every council with its synthesis, opinions, case and timeline.
  Until the first session, a **Get started** checklist walks a new owner
  through adding counselors, connecting an agent and convening.
- **Usage stats:** answers, errors and tokens per counselor.

<p>
  <img src="../../docs/screenshots/5-council.png" width="200" alt="Council: order, effort and default council">
  <img src="../../docs/screenshots/7-pick-models.png" width="200" alt="Picking models with reasoning effort">
  <img src="../../docs/screenshots/6-sign-in.png" width="200" alt="ChatGPT sign-in code shown in the panel">
  <img src="../../docs/screenshots/1-sessions-light.png" width="200" alt="Sessions list">
</p>

Secrets (`npm run setup` creates the first two; set others with
`npx wrangler secret put <NAME> --config wrangler.local.jsonc --env=""` in `apps/hub`):

| Secret | |
|---|---|
| `PANEL_TOKEN` | Panel login (32+ characters, e.g. `openssl rand -hex 32`). Rotating it logs every browser out |
| `KEYS_SECRET` | Encrypts saved API keys (32+ characters). Losing it means re-entering keys |
| `RUNNER_TOKENS` | Optional JSON `{"<token>": "<server name>"}`; servers added in the panel don't need it |

Log in by pasting the panel token; the hub sets a signed, HttpOnly,
`SameSite=Strict` cookie for 30 days. Forms only accept same-origin posts, and
a strict Content-Security-Policy blocks scripts entirely. Model output is
escaped and only a small markdown subset is rendered.
