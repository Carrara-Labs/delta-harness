# The judge on Quick Search: test plan (2026-09-25)

Nic, 2026-09-25: Opus 5.5 + bundle-v4 shipped; now test the judge thoroughly on Quick Search with
the Aperture engineer, fine-tune it, and show it is better at its job with no regressions.
Harness side: this repo. Lanes, gateway, batteries: the engineer. Design reviewed by codex
(consult 55); Stage 0 below changed what goes live.

## What production Quick Search gives the judge

- Every client lane runs 0.2.17, Opus 5.5 medium, bundle-v4, on production Fiber through one MCP
  tool, `fiber_call`. People rows sit at `payload.output.results.people` (nlp-search/run) and
  `payload.output.data` (people-search); the same path holds companies, depth profiles and
  bulk match lists on other operations. Production sets no row-kind flag, so the policy is
  scoped by operation (`when`, commit 5c11528).
- A production list row carries: name, headline, location, current title and company, up to four
  earlier titles and companies, up to eight skills. **No dates, no tenure, no education.**
  `derive`/`checks` on tenure have nothing to read on a list page; they wait for a data plane
  that ships dated rows.

## Stage 0 (done): 195 real pages, live Jev, blind labels

The 09-24 v4 final's 195 `fiber_call` results (24 runs), replayed through the policy with live
Jev; every one of the 751 judged rows labelled blind by codex (ask + row only: fits / not /
unknown). Real people stay on this machine.

| | rows | fits | unknown | not |
|---|---:|---:|---:|---:|
| the pool the agent read | 751 | 260 | 261 | 230 (31%) |

One generic question ("does the row fit; say no only when the row contradicts the ask; a rule
the row cannot show is not a no"), score cut `reject` below which a row is removed:

| reject cut | removed | wrong rows removed (of 230) | fits lost (of 260) |
|---:|---:|---:|---:|
| 0.15 | 43 | 16% | 0.4% |
| 0.30 | 155 | 44% | 0.4% |
| **0.35** | **193** | **57%** | **0.4%** |
| 0.40 | 222 | 62% | 1.5% |
| 0.50 | 287 | 74% | 6.5% |

- Held out by task (two halves of the 20 units): 0.35 removes 70% / 51% of wrong rows, loses
  0% / 0.6% of fits.
- A full rule set per ask (one question per stated rule, written by codex as an expert operator
  would) did WORSE on the 13 list tasks than the one generic question: 44% of wrong rows
  removed and 1.6% of fits lost, vs 51% and 0.5%. Rules a row cannot show and literal title
  rules remove undecidable rows. One calibrated question beats per-ask questions here.
- Second blind reader (codex, xhigh) on the 196 rows a 0.35 replay removed plus 100 kept: agrees
  with the first on 94% of removed and 91% of kept rows, and calls 1 removed row a fit (a senior
  staff product designer at a company the first reader did not count as fintech).
- The agent later fetched 89 of these rows at depth; the 0.35 cut keeps 85 of them.
- Cost: $0.011 for all 751 rows. Filter removes 16% of the bytes of the pages it touches, about
  5% of all `fiber_call` bytes (depth profiles dominate). **The case on production is quality
  (a third fewer wrong people read), not tokens.** A speed effect, if any, comes from the output
  tokens the agent spends on rows, measured live.
- Clean dot-path fields (`current_job.title`) instead of the nested object: no difference.

## What goes live

One change against the control: `judge.json` + `DELTA_JUDGE_KEY` / `DELTA_JUDGE_EGRESS=1`.
In filter mode a row is removed only when it scores below `reject` (0.35, the Stage 0 cut);
`threshold` (0.5) only splits the kept rows into matched and unknown in the `_judge` block. The
tool name is the lane's namespaced one (`aperture__fiber_call`); a bare `fiber_call` judges
nothing.
No `require` rule, no judge tool, no shelf, nothing the agent must write or read first.

```json
"people": {
  "on": "tool.result", "tool": "aperture__fiber_call",
  "when": {"arg": "endpoint", "matches": ["people-search", "nlp-search/run"]},
  "rows": ["payload.output.results.people", "payload.output.data"],
  "row_fields": ["headline", "location", "locality", "current_job", "experiences", "skills"],
  "redact_names": ["name", "first_name", "last_name"],
  "ask": {"from": "run.input", "after": ": \"\"\"", "until": "\"\"\"\n", "thread": 4},
  "questions": {"fits": {"instructions": "Does `row` fit the ask? Judge only what the row shows: the current title and company, the location, earlier roles and companies, the skills. A requirement the row cannot show (dates, tenure, years of experience, education, anything not in these fields) is not a reason to say no. Say no only when the row contradicts the ask: a different role or function, a different location, a company the ask excludes."}},
  "threshold": {"fits": 0.5}, "reject": {"fits": 0.35},
  "mode": "filter", "batch": 5
}
```

## Arms, corpus, repeats (codex 55)

- **Arms:** new image judge OFF vs new image judge FILTER, identical v4 bundle, production MCP,
  fresh twin lanes from `fleet provision`, lanes swapped between repeat blocks. No tag arm; tag
  returns as a small diagnostic only if filter hurts.
- **Upgrade bridge:** a same-day 0.2.17 OFF run on S1, M1, H1, H5, HN2 and the HN5 pivot vs the
  same units on the new image OFF (the 0.2.17 -> 0.2.19 jump, with 0.2.18 inside).
- **Corpus:** the 09-24 24-dispatch manifest + the paging-lab chains P1-P9 without P8 (it
  duplicates H1): 18 P steps. P1's "include them" points at an earlier answer that differs by
  arm; read it separately.
- **Repeats:** 3 per arm on M1, M8, M9, H5, S1, HN2 and the full P1 and P5 chains. This core
  runs first. A conversation is one unit; repeats are averaged before aggregating.

## Reads and bars (registered before the runs)

- Final lists: blind labels on every positively recommended row, per arm. Verified-fit yield
  (fits delivered), wrong share, unknown share, requested count delivered.
- Removed rows: blind labels on every row the filter removed; fits removed as a share of all
  fits in the pool, not of the removed.
- Cost: model + judge + data credits per task and per chain, every attempt counted.
- Speed: time to first message (`o55-extra-metrics.ts` `ttfs_fixed_ms`), wall, model turns,
  output tokens.
- Bars: wrong share down at least 5 points with the paired interval excluding zero; verified-fit
  yield at least 95% of control; all-in cost at most 110% of control; no reproducible severe
  regression. Anything else is inconclusive. A pass authorizes a client canary, not "no
  regressions anywhere": 50 clean runs still leave a 5.8% upper bound on a rare failure.

## Watch list under filter

- Count tasks that sample a page to correct a title count (v4 asks for it): removed rows could
  inflate the corrected figure. S1, S2, S5, S7 against their pinned answers.
- An empty filtered page read as "search exhausted"; paging offsets after removals.
- Refetching removed rows (smaller pages, depth, `_judge.full`), paying twice.
- Keep/cut rosters (H1, H5) that need the rejected people to explain cuts.
- Saves and rationales attached to the wrong person after rows shift. Fixed before any run
  (2026-10-09): QS saves by row path against the stored, unfiltered page, so filter now replaces
  a rejected row in place with `{"_removed": "judge"}` instead of splicing; every index holds.
  Still checked live: every save in the filter arm resolves to the person the agent meant.

## Budget

$320 live + $50 adjudication + $80 contingency: $450 ceiling. The core repeats run first; their
cost forecasts the rest. If the ceiling would be crossed, report incomplete coverage rather than
weaken a bar.
