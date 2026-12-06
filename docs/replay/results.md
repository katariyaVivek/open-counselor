# Replay test: results (2026-12-06)

Rubric and cases were committed before the run ([`rubric.md`](rubric.md),
commit `0354dd1`). Council: the owner's default (GPT-6.2-Astra high and
GPT-6.2-Sol high via the ChatGPT subscription, qwen4-35b-a3b high via a custom
provider). All 18 opinions and 6 syntheses came back.

| Case | Summary-only session | Pack session |
|---|---|---|
| A. Panel 500 after deploy | `85c5d5fa` | `13b43860` |
| B. Login 403 in browsers | `43d4e791` | `a3f8ca40` |
| C. Hammer the credential check | `a95547bc` | `90caccdb` |

The full answers are on each session page in the panel.

## Scores

Scores per counselor: 1 = found and correct, 0.5 = right area but vague or
wrong mechanism, 0 = missed.

### A. Panel 500 (A1 root cause · A2 crash site · A3 fix)

| | Summary | Pack |
|---|---|---|
| Astra | 1 · 0.5 · 1 | 1 · 1 · 1 |
| Sol | 1 · 0.5 · 1 | 1 · 1 · 1 |
| Qwen | 0.5 · 0.5 · 1 | 0.5 · 1 · 1 |
| Synthesis | 1 · 0.5 · 1 | 1 · 1 · 1 |

- **Summary only:** Astra and Sol both inferred that a socket from before the
  deploy kept its old attachment and never sent a new hello. They couldn't say
  where it crashed ("`clis` or a nested `models` field", unverified).
- **With the pack:** every answer named `registry.ts:69` and `online()`
  passing `a.clis` through (`runners.ts:258`). Astra and Sol also explained why
  `?? []` alone would leave an incompatible socket eligible for work.
- **Qwen:** named the right cause as one candidate in both conditions. With
  the code it led with the wrong one (`sanitizeClis` returning undefined).

### B. Login 403 (B1 root cause · B2 mechanism · B3 fix)

| | Summary | Pack |
|---|---|---|
| Astra | 1 · 1 · 1 | 1 · 1 · 1 |
| Sol | 1 · 1 · 1 | 1 · 1 · 1 |
| Qwen | 0 · 0.5 · 0 | 0 · 0.5 · 0 |
| Synthesis | 1 · 1 · 1 | 1 · 1 · 1 |

- Astra and Sol found `no-referrer` → `Origin: null` → 403 and the right fix
  in **both** conditions. The pack added line citations, not correctness.
- Qwen missed it both times. With the code in front of it, it stated as fact
  that real browsers always send a real Origin.

### C. Hammer the credential check (known problems found, of 7)

| | Summary | Pack |
|---|---|---|
| Astra | 4 (C1 C3 C4 C6) | 4 (C1 C3 C4 C6) |
| Sol | 5 (C1 C2 C3 C6 C7) | 6 (C1 C2 C3 C4 C6 C7) |
| Qwen | 4 (C1 C3 C5 C7) | 5 (C1 C2 C3 C5 C7) |
| Synthesis | 6.5 | 6 |

C's answer key came from an earlier pack review, so this case favors the pack
condition.

**New genuine problems** (not in the answer key) that this run surfaced:

- `<redacted>`, the placeholder the rejection message itself suggests, was
  rejected by the old rule (Astra, Sol; pack only). Already fixed by
  placeholder handling in `c3a3a9f`.
- `.env.example` was exempted before directory rules, so `.aws/.env.example`
  passed (Astra, Sol; pack only).
- Provider formats were missing: Stripe `sk_live_`, SendGrid `SG.`, `npm_`,
  `hf_`, Slack webhooks, HTTP Basic (Qwen, Astra; pack).
- Directory bans over-block: `.docker/Dockerfile`, registry-only `.npmrc`
  (Astra, Sol; summary).

Fixes for these are in the same commit as this report.

### Unsupported claims (stated as fact, false or unverifiable)

| | Summary | Pack |
|---|---|---|
| Astra, Sol | 0 | 0 |
| Qwen | 1 (C: "`AWS_SECRET_ACCESS_KEY` is caught via `secret`") | 1 (B: "real browsers do send Origin") |

### Cost

The pack roughly tripled the case size: A from 1.6k to 5.7k characters, B from
1.3k to 4.0k, C from 2.6k to 8.4k. Councils took about the same time. Codex
turns don't report token counts, so subscription usage isn't measurable here.

## Totals

Summing A and B across all three counselors:

| | Summary | Pack |
|---|---|---|
| Root cause (A1+B1, of 6) | 4.5 | 4.5 |
| Where exactly (A2+B2, of 6) | 4.0 | 5.5 |
| Right fix (A3+B3, of 6) | 5 | 5 |
| Review findings (C, of 21) | 13 | 15 |
| Unsupported claims | 1 | 1 |

## What it means

1. **A good written case got the strong counselors to the right answer
   without code.** Root cause and fix scores didn't move. This is the case
   quality gate earning its keep: every summary carried the exact error,
   attempts and constraints.
2. **Packs add precision and verifiability.** The exact crash line, citations
   the seeker can check, fewer "unverified" hedges, and a few more review
   findings, including ones that only show in the code (the `<redacted>`
   placeholder, the `.env.example` ordering). They're cheap, so they're worth
   sending whenever the question is about specific code.
3. **What counselors asked for was mostly runtime evidence, not more code.**
   Across the pack answers, **Would change my mind** asked for:
   - stack traces with file:line (A, all three),
   - the failing attachment's contents (A),
   - the failing request's headers (B, all three),
   - an end-to-end run through the hub (C).

   Only two requests were for unshared code: `sanitizeClis` (A, Qwen, chasing
   the wrong lead) and the `convene` handler (C, deliberately left out). A
   repo clone wouldn't have supplied the runtime evidence; the seeker can.
4. **Qwen is weaker at root-cause debugging but adds breadth in reviews.**
   It missed B twice and led with the wrong cause in A, but found unique items
   in C (`.kube/config`, terraform files, missing provider formats). The
   synthesis carried the right answer every time even when Qwen was wrong.

## Decision

Per the rubric's decision rule:

- **Packs:** keep them and send them by default when the case is about
  specific code. They didn't change root-cause verdicts here, but improved
  precision on every case.
- **Repo clones for Codex: don't build them now.** Pack answers didn't
  repeatedly ask for unshared code that would have changed the answer; they
  asked for runtime evidence.
- **Build instead: a follow-up round.** The seeker answers the synthesis's
  **Evidence to fetch** (stack trace, headers, test run) and the council takes
  a second pass with it. That's the gap this test exposed.

## Follow-up: case A with the evidence (after M3.9)

Once follow-up rounds shipped, the summary-only session for A (`85c5d5fa`) got
a second round with what its counselors had asked for, and no code: the stack
trace through `registry.ts:69` and the stale socket's attachment (no `clis`),
reconstructed from the original bug.

| | Round 1 (summary) | Round 2 (+ evidence) |
|---|---|---|
| Astra | 1 · 0.5 · 1 | 1 · 1 · 1 |
| Sol | 1 · 0.5 · 1 | 1 · 1 · 1 |
| Qwen | 0.5 · 0.5 · 1 | unavailable (its server returned "503 Loading model") |

Both answers now named the crash site and confirmed the mechanism (a v1
attachment, no hello after deploy). Both kept the fix on the hub, and the new
synthesis asked for a regression test using the captured attachment. That's
the same precision the pack gave, from evidence alone. One case, so a signal
only.

## Limits of this test

- Three cases, one run each: a signal, not a measurement. Model answers vary
  between runs.
- The summaries were written by someone who already knew the answers.
  Choosing what to put in context (e.g. naming the Referrer-Policy in B) may
  have helped the summary condition. C's answer key favors the pack condition.
- All three cases are small, single-module bugs in this repository. Bugs
  that span many files are where repo access would matter most, and none were
  tested.
