# Cookbook: the judge

A small, fast reader that scores every row of a large tool result against the user's ask before
the main model reads it. It never writes; it answers yes/no questions per row, and the harness
does the rest: records the scores, marks the rows, removes the rejected ones, or refuses a large
fetch that carries no judgment. Product-neutral: the operator declares where the rows are and
which fields may be read, in one file.

Specs: `spec-judge-lane.md` (modes, policy file), `spec-judge-tool.md` (the agent's own judge and
the recipe shelf), `spec-judge-required.md` (the judge as a fetch parameter),
`spec-judge-generic.md` (providers, derive and checks, filter mode).

Every example below lives in `examples/judge/<name>/` and runs with no network:

```sh
bun src/index.ts judge test examples/judge/tickets-triage/fixture.json
```

## 1. Ten lines to a first judge

`judge.json` beside `vocab.json` in the workspace:

```json
{
  "version": 1,
  "policies": {
    "people": {
      "on": "tool.result",
      "tool": "people_search",
      "rows": "output.data",
      "row_fields": ["title", "company", "location"],
      "ask": { "from": "run.input", "after": "ASK:", "until": "\n---" },
      "questions": { "fits": { "instructions": "Does `row` fit the ask?" } },
      "threshold": { "fits": 0.5 },
      "mode": "tag"
    }
  }
}
```

One tool, several operations (people on some, companies or counts on others): `"when": {"arg":
"endpoint", "matches": ["people-search"]}` judges only the calls whose argument (a dot path into
the call's arguments) is one of the values; every other call reaches the agent untouched and no
`require` rule applies to it. `kind` is the same gate from the result's side, for a producer that
declares what each page holds.

Then a provider (section 3) and the lane is on. `delta judge test <fixture.json>` shows what
would leave the box for one saved result, priced, with no request made, plus the derived values
and check states per row.

## 2. The four shapes

| Mode | What the agent sees | Use it for |
|---|---|---|
| `shadow` | Nothing. Scores go to telemetry. | Measuring a new question or provider before trusting it. |
| `tag` | A `_judge` block at the head of the result: `matched`, `rejected`, `unknown` row indices. Rows untouched. | Letting the agent skip what the judge rejected while everything stays available. |
| `filter` | The same block, and the rejected rows are gone from the list. `_judge.full` names the untouched copy. | Saving the tokens: the agent reads only what survived. |
| `require` (a rule on a policy) | A `judge` parameter on the fetch itself; a qualifying call without one is refused. | Making the judgment part of every large fetch, with a tested default the agent can adapt. |

The agent can also judge on its own terms with the `judge` tool: rows it already holds (by the
call id of an earlier fetch, or inline), its own questions, its own derived values and checks, a
recipe from the shelf as the base. See section 7.

## 3. Providers

Who answers the questions. One `provider` block at the top of `judge.json`; absent means TypeSafe.

| Kind | Config | Needs | Cost and speed (measured 2026-09-22, 3 rows) |
|---|---|---|---|
| `typesafe` | `DELTA_JUDGE_KEY`, `DELTA_JUDGE_EGRESS=1`, optional `DELTA_JUDGE_MODEL` (jev-1.13.0), `_URL`, `_TIMEOUT_MS`, `_PRICE_PER_MTOK` | A key AND explicit egress consent: rows leave for a third party. | $0.00002, 0.7 s |
| `chat` | `"provider": {"kind": "chat", "model": "anthropic/claude-haiku-4.5"}` (model defaults to the utility model) | Nothing new: the rows go only to the operator's own configured providers, pinned to that model, no fallback to the main lane. The model must be in the price table. | $0.0007, 2 s |
| `none` | Automatic when no provider is configured and a policy has only checks. | Nothing. | $0, in-process |

Both live providers gave the same verdicts on the same batch. A chat model's score is what it
SAYS its confidence is, not a token probability: run it in `shadow` first and pick the threshold
from real rows (section 9) before `tag` or `filter`.

## 4. derive and checks: let code do the math

A language model is bad at dates and counts. Compute them first, put the value on the row, and
let the judge read a number; or decide the rule in code and never ask.

```json
"derive": {
  "tenure_months": { "months_between": ["current_job.start", "now"] },
  "age_days":      { "days_between": ["created_at", "now"] },
  "roles":         { "len": "experiences" },
  "total":         { "sum": "amounts" }
},
"checks": {
  "tenure_ok":  { "lte": ["tenure_months", 16] },
  "in_scope":   { "in": ["location", ["San Francisco", "New York"]] },
  "has_receipt": { "exists": "receipt_url" }
}
```

- `derive` runs on the FULL row before projection, so a count is the real count even when the
  row was clipped for the judge. The judge sees `tenure_months: 14` as a field; a question may
  say "`row.tenure_months` is the months in role". Live effect on Jev: the same three rows scored
  0.79 / 0.15 / 0.71 with the judge doing the date math, 0.98 / 0.03 / 0.96 with the number on
  the row.
- `checks` are rules over source and derived values: `lt lte gt gte eq ne in exists`. Each gates
  the verdict like a question, decided in code, no call. A policy with checks and no questions
  is a pure function judge: no provider, no ask, no spend.
- Missing is unknown, never a no: a field the row lacks, a date that does not parse, a string
  where a number was expected. `exists` fails only on a present empty value (null or "").
- Every field a derive or check reads must be in `row_fields` (or `judge_fields` on a call); a
  derive reads source fields only, a check may read a derived name; a derived name may not be a
  projected field's name and may not start with `_`.
- Dates: `YYYY-MM` or `YYYY-MM-DD`, optionally followed by a valid ISO time, which is discarded.
  `months_between` counts calendar-month boundaries (Jan 31 to Feb 1 is 1), not completed
  months; `days_between` needs day precision on both ends. `YYYY` alone is not a date. A span
  that ends before it starts, at the finest precision both ends carry, is bad data: unknown.
- `now` is read once per judgment: the request and the verdict see the same clock.
- A checks-only policy still writes `"questions": {}` and may omit `ask`.

Not provided on purpose: regex (`matches`), `max`/`min`, arbitrary code. Rules that need them
belong in the agent's own turn.

## 5. Verdicts

Every gate (a thresholded question or a check) resolves to pass, fail or unknown, then combines:

| `combine` | match | reject | unknown |
|---|---|---|---|
| `all` (default) | every gate passes | any gate fails | otherwise |
| `any` | any gate passes | every gate fails | otherwise |

A question is unknown when its evidence is incomplete (a named field missing or clipped), when
the provider gave no score, or when the score sits between `reject` and `threshold`:

```json
"threshold": { "billing": 0.6 },
"reject":    { "billing": 0.3 }
```

Below 0.3 is a no, 0.6 and above a yes, between them the row stays visible as unknown. Without
`reject` the threshold is a binary cut. `combine` selects the gates: only the listed ids count
(an unlisted check does not participate), and it may name checks and thresholded questions only:

```json
"combine": { "any": ["has_receipt", "small"] }
```

## 6. The `_judge` block

Tag mode:

```json
{"_judge": {"mode": "tag", "policy": "people", "threshold": {"fits": 0.5}, "checks": ["tenure_ok"],
            "rows": 4, "matched": [0], "rejected": [1, 2], "unknown": [3], "note": "..."}, "output": {...}}
```

Filter mode (each rejected row is replaced in place by `{"_removed": "judge"}`, so every index
still names its original row and a save by path, `tickets[3]`, finds the same row as before):

```json
{"_judge": {"mode": "filter", "policy": "tickets", "rows": 4, "kept": 2, "removed": 2,
            "matched": [0, 3], "rejected": [1, 2], "unknown": [],
            "full": "<workspace>/.delta/spill/<run>.<call>.judge-source.txt", "note": "..."}, "tickets": [...]}
```

When a filter policy cannot remove rows (a bulk page, a view that would not fit under the result
cap, an unwritable copy) it tags instead and the note says why; a page too large even for the tag
block stays untouched, with `tag_reason` in telemetry. Unknown rows are always kept. If the
untouched copy is later gone, re-judging that call by id is refused by name: fetch again.

## 7. The agent's own judge: tool, recipes, shelf

With `tool.enabled: true` in `judge.json` (fields allowlist, budget, sources), the agent gets a
`judge` tool:

```json
{"source": {"call_id": "call_12"}, "ask": "...", "judge_fields": ["title", "current_job.start"],
 "derive": {"tenure_months": {"months_between": ["current_job.start", "now"]}},
 "checks": {"tenure_ok": {"lte": ["tenure_months", 16]}},
 "questions": {"ic": {"instructions": "Is `row.title` an individual contributor sales role?"}},
 "threshold": 0.6, "return": "matches"}
```

- `source.call_id` re-judges rows of an earlier fetch of this run (the untouched copy when that
  fetch was filtered); `source.rows` judges rows the agent holds inline.
- `recipe: "<name>"` starts from a shelf recipe; the caller's questions, derive and checks are
  ADDED (ids must not collide); `replace: true` swaps only the blocks the call supplies and drops
  the recipe's combine. `save: {name, purpose}` writes a draft
  to `skills/judge/<name>.json` after a decided run; `list: true` shows the shelf.
- The operator promotes a recipe by pinning its hash: `delta judge promote <name>` prints the
  line for `tool.recipes.promoted`. A promoted file that drifts fails closed. A recipe hashes
  everything it runs with: fields, questions, derive, checks, combine, threshold, reject.

`examples/judge/shelf-required/` is a complete setup: the `tool` section (an allowlist is
required, `enabled: true` alone is refused), a promoted recipe under `skills/judge/fits.json`,
its hash pinned in `tool.recipes.promoted`, and a `require` rule on the fetch.

Measured on Aperture's bench lanes: offered as an option the agent never called the tool (0 calls
across four variants); named as a fetch parameter it supplied a judgment 10 of 10 times.

## 8. The judge as a fetch parameter

```json
"require": {
  "when": {"arg": "operation", "matches": ["people-search", "nlp-search"]},
  "unless": {"arg": "body.pageSize", "lte": 20},
  "arg": "judge",
  "default": "fits",
  "hint": "This tool's screen argument applies months_in_role in code; name it for tenure asks."
}
```

The tool's schema gains a `judge` object whose description names the default recipe, the other
promoted recipes, and asks for one question per rule the ask states, with arithmetic rules sent
to `derive` + `checks`. A qualifying call without it is refused before anything is fetched. The
result comes back tagged or filtered per the policy's mode.

## 9. Measuring before trusting

1. Run the policy in `shadow` on real traffic. `judge.decision` events carry per-row scores.
2. Take the disagreements between the judge and the agent's own list and have a stronger model
   grade each `{ask, row}` blind: fits / does not fit / unknown. "The agent listed it" is not
   ground truth (on Aperture the judge won 35 to 0 on first-turn asks that way).
3. Pick `threshold` (and `reject`) from the graded rows, per provider and per question.
4. Move to `tag`, read the kept / rejected overlap, then `filter`.

## 10. Examples

| Example | Shows | Provider |
|---|---|---|
| `people-screen` | Tag mode, a derived tenure the judge reads, a tenure check, a thread-aware ask | typesafe |
| `tickets-triage` | Filter mode, an age in days, a reject band, a literal ask | typesafe |
| `articles-brief` | A chat model as the judge, freshness as a check, relevance as a question | chat |
| `expenses-audit` | Checks only: no provider, no ask; `combine.all` over two rules; rejected = violations | none |
| `companies-list` | `kind` gating, membership and range checks, a question on a description | typesafe |
| `shelf-required` | The tool section, a promoted recipe with a derive, its pin, and a `require` rule on a filter policy | typesafe |

Each directory holds the operator's `judge.json` and a `fixture.json` with a synthetic result.
`test/judge-examples.test.ts` dry-runs all of them.

## 11. Telemetry

`judge.call`: `provider`, `model`, `rows`, `latency_ms`, `input_tokens`, `cost_usd`, `status`.
`judge.decision`: `mode`, `rows_in`, `rows_judged`, `rows_abstained`, `rows_empty`,
`rows_would_filter` (below every threshold, the shadow counter), `tagged`, `tag_matched`,
`tag_rejected`, `tag_unknown`, `filtered`, `removed`, `filter_reason`, `skipped`, `charged_usd`,
and for the tool and required paths `origin`, `recipe`, `recipe_status`, `recipe_adapted`,
`effective_hash`. In telemetry exports, scores, questions and recipe names ride only with
payload consent; the judge request itself always carries the projected rows and the questions
to the provider the operator authorized.
