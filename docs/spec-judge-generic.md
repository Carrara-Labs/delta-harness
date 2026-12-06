# Spec: a generic judge (provider-agnostic, filter mode, checks)

Status: draft for codex review, 2026-09-22. Branch `feat/judge-lane`.

Direction (Nic, 2026-09-22): support both a tag judge and a filter judge, configurable in one
line; be vendor-agnostic (TypeSafe Jev is one classifier among several, cheaper ones will
come); help the judge with math through function-based evaluation (tenure, counts, lengths)
instead of trusting a language model with arithmetic; keep it lean, easy to configure, easy to
understand; document with cookbooks.

Three changes, one per section, each its own commit.

## 1. Provider-agnostic judge

Today `JudgeClient` speaks TypeSafe's wire (state + Noul questions, `answers` keyed
`<question>__<row>`), and the lane reads Noul answers itself (`noulOf`). The contract moves up
one level so the lane never sees a wire.

```
JudgeBatch  = { ask: string, rows: Projected[], questions: Record<qid, {instructions, criteria?}> }
JudgeResult = { ok: true,  scores: Record<qid, number>, inputTokens, costUsd, model, modelMatched, latencyMs }
            | { ok: false, error, class, status?, latencyMs }
JudgeClient = (batch: JudgeBatch, signal?) => Promise<JudgeResult>
```

A score is the probability the answer is yes, in [0,1]; an id missing from `scores` abstains.
`buildRequest` keeps assembling the batch (projection, scrubbing, `row` binding) but no longer
emits `type: "noul"`; that is the TypeSafe provider's business.

Two providers, one file `src/judge-providers.ts`:

- `typesafe`: today's HTTP client moved as is. Encodes each question as a Noul, decodes
  `answers` with `noulOf`, prices `usage.input_tokens` with `pricePerMtok`.
- `chat`: any chat model through the harness's own provider cascade (`chatVia`), the same
  path the utility lane uses. One request per batch: a system line that says "answer each
  question with the probability, 0 to 1, that the answer is yes; missing evidence is 0.5 or
  omit", the batch as JSON, and a required JSON object reply `{ "<qid>": p }`. Parsed
  strictly: non-object, non-finite or out-of-range values abstain that id. Cost is the
  model's own reported usage (`res.usage.costUsd`), so no price env is needed.

Configuration, `judge.json` top level, optional:

```json
"provider": { "kind": "typesafe" }                      // default when DELTA_JUDGE_KEY is set
"provider": { "kind": "chat", "model": "anthropic/claude-haiku-4.5" }   // any slug; default = the utility model
```

Consent stays where the data goes. `typesafe` needs `DELTA_JUDGE_KEY` + `DELTA_JUDGE_EGRESS=1`
(a new third party sees rows). `chat` needs neither: the rows already go to that provider as
the main model's context. The lane is on when a provider can be built and the file has
policies or the tool; boot names the provider once. `DELTA_JUDGE_MODEL` / `_URL` /
`_TIMEOUT_MS` / `_PRICE_PER_MTOK` keep their meaning for `typesafe`; `provider.model` in the
file wins over the env for `chat`.

Telemetry: `judge.call` gains `provider`. The lane's `model` attribute is whatever the
provider reports as configured (never provider-authored text, as today).

Not in scope: mixing providers per policy, logprob-based scoring on the OpenAI wire (a later
provider if it measures better), streaming.

## 2. Filter mode

`mode: "filter"` on a policy (and so on a required-judge rule's per-call policy). Same
judgment as tag, same `_judge` block at the head, and each rejected row is replaced in place by
`{"_removed": "judge"}` before the agent sees the result, so indices hold (as built; the draft
spliced rows out). Unknown rows stay. The block reads:

```json
"_judge": { "mode": "filter", "policy": "...", "threshold": {...}, "rows": 120,
            "kept": 71, "removed": 49, "unknown": [3, 17], "matched": [...],
            "removed_ids": ["...", ...],           // when the policy names an `id` field
            "full": "<spill path>",                 // the untouched result, for the agent to read
            "note": "..." }
```

Indices in the block are over the FILTERED list (what the agent sees). `removed_ids` are the
values of `policy.id` (a new optional dot path, e.g. `id`) for removed rows so the agent can
name what was dropped; without an `id` field the block carries `removed` as a count only.

Removal walks `policy.rows` paths in order, drops by original index, and handles the three
shapes `resolveRows` reads: object rows, columnar tiers (row tuples, header untouched), and
declared bulk wrappers (the wrapper element is dropped whole). Row counts elsewhere in the
result (a `total` field) are not touched: the block states the numbers.

The untouched result is spilled through the existing spill helper (the same file shape the
result cap uses) so nothing is lost: the journal keeps the untouched text too, so
`judge({source:{call_id}})` re-judges every row, filtered or not. If the spill cannot be
written the call falls back to tag (block says `mode: "tag"`, `note` names why), never to an
unrecoverable drop.

Bound: if removing rows leaves an empty list, the block says so (`kept: 0`) and the result is
still valid JSON with the empty list. Refused calls and tool errors are not judged (as today).

Telemetry: `judge.decision` gains `removed` (count) next to `tag_*`.

## 3. Checks: function-based evaluation

A policy, a recipe, and an agent's per-call judgment may carry two new blocks beside
`questions`:

```json
"derive": {
  "tenure_months": { "months_since": "current_job.start" },
  "roles":         { "count": "experiences" },
  "bio_chars":     { "len": "headline" }
},
"checks": {
  "tenure_ok":  { "lte": ["tenure_months", 16] },
  "has_roles":  { "gte": ["roles", 2] },
  "title_ic":   { "matches": ["title", "(?i)\\b(bdr|sdr)\\b"] },
  "in_scope":   { "in": ["location", ["San Francisco", "New York"]] }
}
```

- `derive` runs BEFORE the judge is called and adds computed fields to the projected row, so
  the judge receives a row that already carries `tenure_months: 14` and scores the actual
  value against what the ask expects instead of doing date arithmetic. This is the primary
  path (Nic, 2026-09-22): compute first, feed the value, let the classifier classify. `checks`
  is the optional second half for rules that need no judgment at all. Functions, all pure:
  `months_since(field)`, `days_since(field)`, `months_between(a, b)`, `len(field)` (string
  chars or array length), `count(field)` (array length), `sum(field)`, `max`/`min` over an
  array of numbers. Dates parse as ISO `YYYY-MM-DD`, `YYYY-MM`, `YYYY`, and epoch ms; anything
  else is undefined. `now` is injected by the lane (test seam).
- `checks` are boolean rules over row fields, derived fields and literals: `lt lte gt gte eq
  ne in matches exists`. A check whose inputs are undefined is UNDECIDED, never false.
- In `classifyRow` a check is a gated question with score 1 (pass) or 0 (fail), undecided when
  its inputs are missing, so `combine` and `threshold` semantics are unchanged: `all` rejects
  on a failed check, `any` accepts on a passed one. Checks are gated by default (they are
  rules); `combine` can name them like questions; ids share one namespace with questions.
- The judge never sees a check. A policy with checks and NO questions makes no judge call at
  all: a pure function judge, priced at zero.

Why declarative and not code: the harness has no sandbox for agent-written functions; a
declared operation is hashable (recipes pin by content), safe (no execution surface), readable
by an operator, and covers the failures we measured (date arithmetic, counts, lengths, list
membership). The op table is one object; adding an op is one line. A `python`/`js` check is
explicitly out of scope; if a case needs it the agent can compute in its own turn.

Hashing: `derive` and `checks` join `DEFINITION_KEYS` and the canonical hash. Recipes carry
them; per-call judgments may add checks the same way they add questions (additive under a
named recipe, `replace: true` swaps). `judge_fields` must cover every field a derive or check
reads, or the definition is refused with the field named.

Telemetry: `judge.decision` gains `checks` (count of check rules) and `checks_failed` (rows a
check rejected); safe attributes.

Dry run: `delta judge test` prints derived values and check verdicts per row.

## Order and tests

1. Providers (A): unit tests for both providers on a fake fetch / fake `chatVia`; a live wire
   smoke of each against the three captured envelopes (scratchpad, not committed).
2. Filter (B): unit tests on all three row shapes, spill, fallback to tag, empty list; live
   read on a bench lane later (the engineer's swap).
3. Checks (C): unit tests per op, undecided on missing, pure-function policy makes no call,
   recipe hash changes with a check; dry-run on the real min-tier envelope with a tenure check.
4. Docs: `docs/cookbook-judge.md` with runnable examples (`examples/judge/*`) for several
   knowledge-work tasks; a test loads every example through the parser and the dry run.

## As built (2026-09-22, codex consults 46 to 49)

What differs from the draft above, and why.

- **Providers.** `src/judge-providers.ts`: `typesafe`, `chat`, and `none` (a lane that runs
  checks-only policies with no model). A chat model the price table does not know is refused at
  boot (an unpriced judge cannot be reserved for). The chat reply must be one JSON object (a
  fence around it is tolerated, prose is not); a chat provider claims no `model_matched` (the
  wire echoes the requested slug). Reservations are per batch (`lane.estimate`), sized on rows
  × questions; a request our own deadline cut is still charged.
- **Verdict.** Every gate resolves to pass | fail | unknown before combining: a missing score is
  unknown, never a no. Optional `reject` (per question in a policy, one number in a recipe or
  call) opens an unknown band between it and the threshold. `combine` is accepted in policy
  files too, over thresholded questions and checks.
- **derive.** Ops as built: `months_between`, `days_between` (endpoints: a field or `"now"`),
  `len` (code points or elements, bounded), `sum`. Not built, on purpose: `months_since` and
  `days_since` (write `["field", "now"]`), `count` (`len`), `max`/`min`, `matches` (regex is
  an unbounded evaluation surface). Dates: `YYYY-MM` or `YYYY-MM-DD` with an optional valid
  time; `YYYY` alone, impossible dates, malformed times and spans that end before they start
  are absent. Derived names ride the projected row as plain fields (`row.tenure_months`), may
  not shadow a projected field, may not start with `_`, and a derive reads source fields only
  (no derive of a derive). A declared derived name never falls back to a row field of the same
  name.
- **checks.** `exists` is unknown on a missing value and fails only on a present empty one
  (null or ""). Checks decide whatever the provider does: on a failed request, an empty reply, a
  cooldown, a missing ask, or a budget denial, the question is unknown and the checks still
  gate. A checks-only policy makes no call, needs no ask, and reserves nothing.
- **One clock.** `Decision.now` is read once per judgment and used for the request, the tag and
  the tool's classification.
- **Filter.** Only the one row list that resolved is edited, in place (any last path segment,
  indexed or not). A bulk page is NOT filtered (one wrapper per requested id is a positional
  contract): it falls back to tag, and the block's note says why. The draft's `policy.id` and
  `removed_ids` were cut. A rejected row is replaced in place by `{"_removed": "judge"}`, never
  spliced out: Quick Search saves a person by row path (`output.data[3]`, `refs[k]`) resolved
  against its stored, unfiltered copy, so a splice would attach a save to the wrong person
  (Aperture, 2026-10-09). `source_indices` is gone with the splice. The untouched result goes to `judgeSourcePathFor` (its own file beside the
  spill) before any row is removed; the judge tool's `call_id` source reads it first, and a
  filtered call whose file is gone is refused by name rather than re-judged from the survivors.
  A view that cannot stay whole under the result cap, or a source that cannot be written, falls
  back to tag.
- **Composition.** One helper (`composeRecipe`) serves the standalone tool and the required
  fetch: under a recipe, `questions`, `derive` and `checks` are added (ids must not collide),
  `replace: true` swaps each block supplied; the effective definition and its hash carry every
  block. A required judgment inherits no optional block from the base policy.
- **Telemetry.** `judge.call` carries `provider`; `judge.decision` carries `filtered`,
  `filter_reason`, `removed` beside the `tag_*` counts.
- **Scope by operation (2026-09-25).** A policy may carry `when: {arg, matches}` (the shape of
  `require.when`): only calls whose argument matches are judged or can require a judgment. It
  lets a lane judge a tool whose producer declares no row kind (Aperture's prod Fiber gateway sets
  no `_rows_kind`), keyed on the operation the caller asked for.
