# Open Counselor v0: build plan

The smallest version that is genuinely useful: an agent running anywhere
(including a cloud coding session) calls `convene`, a council of two or three
different models answers, everything is recorded, and the owner can read the
transcript from a phone.

## Constraints

- **No paid API credits** for now.
- The owner **has subscriptions**: ChatGPT, Claude, Gemini.
- **Free hosting only.** Supabase free tier is out: free projects pause when
  idle, which breaks "always on".
- The owner works **mostly from a phone / cloud sessions**, not at a PC.

## Architecture

```
  Seeker agent (anywhere)                         Owner (phone / browser)
        │  remote MCP (HTTPS, bearer token)              │  Cloudflare Access login
        ▼                                                ▼
 ┌───────────────────────── Hub: Cloudflare Workers (free) ─────────────────────────┐
 │  MCP server (Agents SDK)   Control panel (static assets)   Runner API (WebSocket) │
 │  Session Durable Object: one per session, runs the steps, resumable              │
 │  D1: append-only ledger (cases, turns, decisions, outcomes, costs)                │
 │  Built-in counselors: Workers AI (free daily quota), Gemini API (free-tier key)   │
 └───────────────────────────────────────────┬──────────────────────────────────────┘
                                             │ outbound connection from runner
                                             ▼
 ┌──────────────── Runner (free-tier VM, always on; or owner's PC) ─────────────────┐
 │  Picks up turns, runs official CLIs in answer-only mode, posts replies back      │
 │  codex exec (ChatGPT login)   gemini -p (Google login)   claude -p (Claude login)│
 └──────────────────────────────────────────────────────────────────────────────────┘
```

### Hub: Cloudflare, free plan

| Piece | Cloudflare product | Why |
|---|---|---|
| Remote MCP endpoint | Workers + Agents SDK | Built for remote MCP servers; free plan supported |
| Session engine | Durable Objects (SQLite-backed, available on free plan) | One object per session holds its state and steps, so sessions survive restarts and can run for minutes via alarms |
| Ledger | D1 | Queryable history across all sessions; 500 MB per DB on free |
| Control panel | Workers static assets | Same deployment, no extra host |
| Panel login | Owner token + signed cookie (Cloudflare Access can be layered on later) | No Zero Trust setup needed |
| Free counselor | Workers AI | Open models with a free daily allocation, no key needed |
| Secrets | Worker secrets | Owner token, runner tokens, optional API keys |

Free-plan limits are daily and reset at 00:00 UTC. Worker CPU limits on the
free plan count CPU time, not time spent waiting on model responses, which is
where nearly all of a session's time goes.

### Runner: subscriptions through official CLIs

A small Node/TypeScript daemon that:

1. Opens an **outbound** WebSocket to the hub with its runner token (no open
   ports, works behind any network).
2. Advertises which counselors it can serve (`codex`, `gemini`, `claude`),
   based on which CLIs are installed and logged in.
3. Receives a turn, writes the prompt to stdin of the CLI in **non-interactive,
   answer-only mode**, collects the text, and sends it back.

Rules for runners:

- **Official CLIs only.** The runner never reads, copies, or forwards the CLIs'
  stored credentials. Each CLI keeps its own login.
- **Answer-only.** Each CLI runs in an empty temp directory with tools, file
  writes, and command execution disabled (read-only sandbox / no tool
  permissions). A counselor gives advice; it doesn't act. Case text may contain
  prompt injection, so this matters.
- **Personal use only.** Subscription counselors serve the owner's own agents
  and never join councils for other people's agents (the future Party layer).
- **Provider terms are the owner's call.** Rules for automated/headless use of
  consumer plans have changed several times in 2026 (notably for Claude:
  consumer-plan logins are for Claude's own products, and programmatic use may
  draw from a separate usage pool). The hub doesn't decide this for the owner:
  it offers each subscription CLI (Codex by default, Claude Code only if the
  owner installs it with `OC_CLIS`) and says, wherever one is added, that
  whether to use it is between the owner and that provider. API keys remain
  the alternative.

Where the runner lives:

- **Always-on (recommended):** a free-tier VM (e.g. Oracle Cloud Always Free or
  Google Cloud's free e2-micro). Log in to each CLI once over SSH using its
  headless/device login flow.
- **Owner's PC:** fine too; its counselors are simply online only while it's on.

Councils convene with whoever is online. A turn for an offline counselor waits
up to a timeout, then the session continues without it and records that.

## Counselor adapters (v0)

| Adapter | Runs in | Cost | Status in v0 |
|---|---|---|---|
| `workers-ai` | Hub | Free daily quota | M1, guarantees a council of at least one with zero setup |
| `gemini-api` | Hub | Free tier with an AI Studio key (verify current quota) | M1 |
| `codex-cli` | Runner | ChatGPT subscription | M3 |
| `gemini-cli` | Runner | Google account / Gemini subscription | M3, but retired for consumer accounts on 2026-06-18 (replaced by the closed-source Antigravity CLI); use `gemini-api` instead |
| `claude-code` | Runner | Claude subscription | M4 ✅: opt-in at install (`OC_CLIS=claude-code`); the owner decides whether their plan's terms allow it |
| Paid API keys (Anthropic, OpenAI, OpenRouter...) | Hub | Owner's credits | Later, same adapter interface |

All adapters implement one interface:
`respond(turn: { role, mode, caseBrief, transcript }) -> { text, usage, model }`.

## MCP tools (v0)

| Tool | Does |
|---|---|
| `convene(case, mode, counselors?, budget?)` | Opens a session, returns `session_id` immediately; waits up to ~60 s and returns the synthesis if ready |
| `get_session(session_id)` | Status, each counselor's answer so far, synthesis when done |
| `follow_up(session_id, evidence, notes?, question?, pack?)` | Follow-up round to the same council (shipped in M3.9) |
| `close(session_id, decision, reason)` | Records the seeker's decision (covered by `record_outcome`'s `decision`, shipped in M3.6) |
| `search_records(query, kind?, verdict?)` | Past cases, counsel, follow-ups, decisions, outcomes, best match first (shipped) |

Sessions are **asynchronous** by design: runners can be slow or offline, and
cloud agents may disconnect. The seeker can always come back with
`get_session`.

v0 modes: `advise`, `critique`, `hammer`. Others (debate, guide, solve, praise,
open floor) come after the flow is proven; they mostly differ in prompts and
round structure.

## Session flow (v0)

1. `convene` writes the **case** to D1 and creates a Session Durable Object.
2. **Independent round:** each counselor gets the case brief only, in parallel.
3. **Synthesis:** one counselor (default: a hub-side model) summarizes agreement,
   disagreement, and the strongest arguments, citing which counselor said what.
4. Optional `ask` rounds append to the transcript.
5. `close` records the decision. An `outcome` can be appended later.

Every step is an append-only row before anything else happens, so a crash
resumes from the last recorded step.

## Records (D1 schema sketch)

```
cases      (id, created_at, seeker, mode, brief, budget_json)
sessions   (id, case_id, status_event, created_at)        -- status as events, not updates
counselors (id, adapter, model, version, profile_json)
turns      (id, session_id, round, counselor_id, kind, content, usage_json, created_at)
decisions  (id, session_id, decision, reason, created_at)
outcomes   (id, session_id, outcome, created_at)
corrections(id, target_table, target_id, note, created_at)
```

- The code has **no UPDATE or DELETE paths** on these tables; corrections are
  new rows. A separate owner-only purge exists for true emergencies (e.g. a
  leaked secret) and is itself recorded.
- **Redaction before write:** case briefs and replies pass through a secret
  scanner (API-key, token, and private-key patterns) before storage.
- Optional mirror to a markdown/linked-notes vault (Obsidian-style) or a git
  repo comes later as an export, not a dependency.

## Security

- MCP endpoint: bearer token per seeker (owner creates tokens in the panel, stored hashed, revocable).
- Runner endpoint: separate token per runner, revocable.
- Panel: owner-token login, signed HttpOnly SameSite=Strict cookie, strict CSP, no JavaScript.
- Budgets: per-session bounds (council size, 3 rounds, per-turn timeouts,
  retry limit) and daily limits per agent and in total (rounds, API tokens),
  plus an owner pause switch that also stops running sessions.
- Counselor output is returned to the seeker as **data** (clearly labeled),
  never as instructions.

## Repo layout

```
apps/hub/        Cloudflare Worker: MCP, session DO, D1 ledger, panel, Workers AI + Gemini adapters
apps/runner/     Node daemon: hub connection + CLI adapters
packages/core/   Shared types, case/turn schemas, prompts per mode, redaction
docs/
```

TypeScript throughout; `wrangler` for the hub; tests with Vitest (hub tests
against the local Workers runtime).

## Milestones

| | Deliverable | Done when |
|---|---|---|
| **M1** ✅ deployed | Hub skeleton: MCP `convene` / `get_session`, Session DO, D1 ledger, `workers-ai` + `gemini-api` counselors, `advise`, `critique`, `hammer` modes | A cloud agent session calls `convene` and gets a 2-counselor answer with synthesis; rows are in D1 |
| **M2** ✅ | Control panel (read-only): session list, transcripts, costs; owner-token login (Cloudflare Access optional later) | Owner reads a full transcript from a phone |
| **M3** ✅ | Runner with `codex-cli` and `gemini-cli`; runner tokens; offline handling | A council includes a subscription-backed model running on a free VM |
| **M4** ✅ | `claude-code` adapter, `critique` + `hammer` modes, `ask`, `close`, `search_records`. Done: the modes (M1), `ask` as `follow_up` (M3.9), `close` as `record_outcome` (M3.6), `search_records` (ranked search over cases, counsel, follow-ups and outcomes; also the panel's search box), and `claude-code` (answer-only: no tools, no MCP servers, no saved sessions; installed only on request, terms left to the owner) | Full v0 tool set works end to end |
| **M3.5** ✅ | Panel-managed councils: subscription sign-in through the server, encrypted API keys (Gemini, OpenRouter, OpenAI, Workers AI), model + reasoning effort per counselor, default council and order, server tokens with a one-command installer | The owner sets up and changes councils from a phone without a terminal |
| **M3.6** ✅ | Case quality gate (case kinds with required evidence), outcome records (`record_outcome`, panel form, credit per counselor), sign-in phishing warning. Chosen by the council itself (session 144225bb) over repo clones and an Obsidian vault | Thin cases are sent back before any spend; outcomes show which counsel works |
| **M3.7** ✅ | Case packs: excerpts with line numbers, diff and base commit shared with every counselor; credentials rejected before sharing; only a manifest kept; citations and "Evidence to fetch" in answers | Counselors judge the seeker's actual code |
| **M3.8** ✅ | Replay test: 3 solved cases, summary-only vs pack ([results](replay/results.md)). Packs add precision, not root-cause wins; counselors mostly asked for runtime evidence. Decision: no repo clones for now; next is a follow-up round where the seeker answers "Evidence to fetch" | Data-backed decision on repo access |
| **M3.9** ✅ | Follow-up rounds: the seeker brings back what the council asked for (`follow_up`: evidence, notes, a sharper question, more code); counselors see the last synthesis and their own answer and say what the evidence settled. Up to 2 per session; packs kept 24 h for them; `follow_ups` table; panel shows rounds | Closes the gap the replay test exposed |
| **M5** ✅ | Agent tokens in the panel (hashed, shown once, revocable, last used, daily count; replaced the `SEEKER_TOKENS` secret, since removed), daily limits (rounds per agent and in total, API tokens), pause switch that also stops running sessions | Ready for daily use |
| **M5.1** ✅ | OAuth connector: add the hub by URL in Claude (incl. cloud sessions), Claude Code, ChatGPT, Codex and Antigravity. Sign in with the panel token, consent page names the app and its return address, owner picks the agent name; each app is an agent with limits and Disconnect | No tokens to copy |

## What the owner needs to set up

1. A **Cloudflare account** (free). Create an API token for deploys so cloud
   sessions can run `wrangler deploy`.
2. Optionally a **Google AI Studio API key** (free tier) for `gemini-api`.
3. For M3: a **free-tier VM** account, then SSH in once to install and log in to
   the CLIs.

## Open risks

- Provider terms for automated use of consumer subscriptions: the owner's
  decision per provider (see above); the hub states it and never enables a
  subscription CLI the owner didn't install.
- Free-tier quotas: Workers AI and Gemini free limits are modest; fine for
  personal use, and the council degrades gracefully when a counselor is
  rate-limited.
- CLI behavior and flags change; adapters are thin and isolated so they're
  cheap to fix.
