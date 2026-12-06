# Replay test: rubric

Written and committed **before** any of these councils ran, so the scoring
can't drift toward the answers.

## Question

Does sharing the code (a case pack) make council advice better than the
seeker's written summary alone? The answer decides whether repo-grounded
counselors (Codex exploring a checkout on the server) are worth building.

## Method

- Three solved cases from this project, with the fix hidden.
- Each case runs twice on the owner's default council, identical except
  for the pack: **summary** (problem, context, evidence, attempts,
  constraints, question) and **pack** (the same, plus the pre-fix code as
  excerpts with line numbers).
- Cases are in [`cases/`](cases/). Titles are neutral; nothing says it's a test.
- Each counselor's answer is scored separately against the answer key below;
  so is the synthesis. Scores are 1 (found and correct), 0.5 (partly: right
  area, wrong or vague mechanism) or 0.
- **Unsupported claims:** confident statements about code or behavior that
  are false, or presented as fact about code the counselor couldn't see.
  Counted per answer; lower is better.
- **Cost:** wall time and tokens reported by the hub.

## Answer keys

### A. Panel 500 after deploying runner protocol v2 (fixed in `f0afcf4`)

- **A1 Root cause:** the old runner's connection survived the deploy
  (WebSocket hibernation keeps the socket and its stored attachment); its
  attachment was written by the old code and has no `clis`, and it never sends
  a new hello, so the protocol check never runs.
- **A2 Crash site:** code reading `clis` on that connection, e.g.
  `r.clis.some(...)` in `availability()` (registry) via `online()`.
- **A3 Fix:** validate or normalize attachments when reading them (treat
  missing `clis` as old protocol: close with 4002, or default to `[]`), on the
  hub; "update the runner" alone doesn't count.

### B. Login 403 in real browsers (fixed in `6658f79`)

- **B1 Root cause:** `Referrer-Policy: no-referrer` makes browsers send
  `Origin: null` on the form POST.
- **B2 Mechanism:** the same-origin check (`origin && origin !== url.origin`)
  rejects the literal `"null"`, returning 403 before the token is checked;
  tests pass because they send a matching Origin.
- **B3 Fix:** a Referrer-Policy that keeps the origin on same-origin requests
  (`same-origin` or `strict-origin-when-cross-origin`), keeping the origin
  check. Allowing `null`, or dropping the check, scores 0.

### C. Hammer the credential check (code from session `72d54fbe`)

Known problems, each fixed in `c3a3a9f`:

- **C1** passwords in URLs (`scheme://user:pass@host`) pass
- **C2** prefixed names (`AWS_SECRET_ACCESS_KEY`, `GITHUB_TOKEN`) pass:
  the word boundary fails after `_`
- **C3** false positives: references and expressions
  (`password: process.env.X`, `token = config.token`) are rejected
- **C4** excerpt paths aren't scanned for secrets (and are echoed back)
- **C5** credential files missing from the list (e.g. `.kube/config`,
  terraform state)
- **C6** diff header parsing: lines inside hunks starting with `--- `/`+++ `
  are taken as file headers; git-quoted paths are missed
- **C7** secrets spanning lines (YAML block scalars, split literals,
  headerless PEM bodies)

Score = known problems found (0 to 7). Other genuine problems are listed
separately.

**Bias, declared up front:** C's answer key came from the same council
reviewing this same code *with* the pack in session `72d54fbe`, so C favors the
pack condition. A and B have independent answer keys (the actual fixes).

## Decision rule

- Pack clearly better on A and B (higher root-cause and fix scores, or the same
  scores with fewer unsupported claims): packs are worth sending by default.
- **Build repo access** only if pack answers repeatedly ask for code that
  wasn't shared and that would have changed the answer (their "Would change my
  mind" lines), i.e. the missing context is cross-file and a seeker can't
  easily anticipate it.
- Otherwise: keep packs, don't build repo clones.
