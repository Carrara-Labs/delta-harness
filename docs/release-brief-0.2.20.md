# Release brief - Harness 0.2.20

Status: **PUBLISHED 2026-12-06 15:57 UTC (tag `v0.2.20`, build 37cfb29): npm, container image,
binaries, site.** Gate passed on the source image (build cded304); post-publish check on the
released image passed.

## What is in it

Four things found while 0.2.19 was tested on a real fleet. No schema migration.

1. **A run that reaches its step limit hands back in its own words.** One closing model call,
   text only, same tools on the wire so the cached prefix is read. The near-limit notice now
   stays up from 85% with the real step count. The result carries `incomplete_details`.
   Unchanged for consumers: status `failed`, the `budget exhausted: ...` error string, the
   `budget` error event.
2. **A nearly full DELTA.md is rewritten shorter by the agent's own model**, after a finished
   run, at 90% of the cap, toward 60%. Only the section under `Learned` can change.
3. **`spawn_subagent` works on a lane with a raised policy budget.** The child now gets the
   parent's prompt budgets and model settings.
4. **Reflection no longer keeps a transient fault as a lesson**, and a lesson a later run
   confirms counts as a second occurrence instead of a reworded copy.

Also: releases publish to npm by trusted publishing; the stored token is no longer read.

## Review

Three independent review rounds at the highest effort, on the whole branch: four advisory
findings, then one blocking and four advisory, then three advisory. Every one fixed with a test.
The blocking one was mine: the reflection's "already stored" block ignored the memory isolation
flag on a shared database. 1,091 tests, lint and typecheck clean on cded304.

## The gate

Same test workspace and lanes as 0.2.19. Each item was checked on the chat lane with the lane's
real prompt, tools and model.

### 1. The step limit, forced to 12 steps for one run

Pass. The notice appeared at step 11: the agent delivered the nine answers it had, and at step
12 closed its own task. The closing call then wrote a 1,650-character hand-back (what was
confirmed, what was not checked, where to pick up) with no tool call, 98% of its input read
from cache. The task reported status `failed`, the unchanged error string, and
`incomplete_details {reason: "max_steps", steps: 12, max_steps: 12}`. The app needed no change.

A run can therefore end `failed / max_steps` having done everything a person needed, because
the agent used its last steps to finish. A host should read its own task state first.

### 2. The self-file rewrite, with the cap lowered so the lane's file sat at 94%

It took three builds, and the gate found what tests had not:

- **Build 1 never fired.** The rewrite was tied to the `DELTA_ALLOW_SELF_WRITE` flag; a
  trusted-profile lane writes its self-file with no flag. The gate is now the grant the run
  itself had.
- **Build 2 fired and its answer was dropped in silence.** The call's output cap was sized to
  the answer, and a model that thinks spent the cap on thinking. No cap of its own now; a
  refusal emits `self.compact_refused` and a `[self]` log line; an answer that is only too long
  gets one retry.
- **Build 3 passed.** One call, 4,529 to 2,817 bytes (59% of the cap), everything above
  `Learned` byte-identical, 16 notes to 7. While the call ran, `/v1/busy` reported busy with no
  run active, and the host did not rest the machine under it.

What it forgot was mostly right (principles the identity already states) and partly a loss (two
notes of exact request shapes). The instruction now ranks what to keep: exact names, shapes,
numbers and limits found by failing come first. Measured on a dense fixture, five runs each:
irreplaceable facts kept 5 to 6 of 8 before, 7 of 8 in all five runs after.

**Final build (cded304), same test:** one call, 4,529 to 2,847 bytes (59% of the cap), identity
byte-identical, 16 notes to 7, no refusal and no retry. The note of request shapes that the
previous build had dropped survived in full, with the record shape and its limits. Dropped: the
five principles the playbook already states, one note of cost advice, and one exact fact that did
not fit. This test cut the notes by 65%; a real lane's cut is nearer 54%.

### 3. Sub-agent

Pass. Through the real tool call: the child answered in 1.3 s. Before, 13 of 13 calls failed.

### 4. Reflection

Pass. Four runs, each followed by a reflection; no "retry" or "times out" note stored. On the
lanes' utility model, with a transcript of two timeouts that worked on retry: the false lesson
was stored 6 of 6 times before and 0 of 12 after; a real preference was stored 16 of 16 both
ways.

### 5. All four lanes on the final build

Pass. One run on each lane, no tool error, cache share 90 to 94%, longest app call 337 ms,
telemetry arriving within 2.0 s. Each swap changed the image and nothing else.

## For the operator

- After the first rewrite on a lane whose file is full, read the before and the after once. The
  before is kept as a revision.
- After the upgrade, look once at what each agent's memory holds: a lane that met a transient
  fault on an older version may carry a note that a tool "times out, retry first".
- A sub-agent child reads the lane's policy but has none of the lane's MCP tools. A policy
  that tells every run to call such a tool needs a short section for children, or the tool
  should stay out of that lane's profile.

## Rollback

Swap the image back to 0.2.19. No migration.

## Post-publish check on the released image

**Pass, 2026-12-06 16:01 to 16:06 UTC.** The four test lanes were moved from the candidate to
`ghcr.io/carrara-labs/delta-harness:0.2.20` (index digest `sha256:79e3b1ac…84c8`; the linux/amd64
manifest under it is `sha256:1b8d3c28…8ec2`). Each swap changed the image and nothing else:
`/healthz` reports 0.2.20 and build `37cfb2910b91908a6294b97d39893ddbb8f337e0`, database
`user_version` unchanged, self file and workspace files unchanged, lane settings at their real
values.

- Two hand-suspend wakes on the chat lane: 0 of 2 hung; runs started 6.3 and 8 s after creation
  and finished in 13 and 17 s; longest app call 112 ms.
- One chat run on the awake lane (30 s) and one alignment run (76 s): both succeeded, no tool
  error.
- Telemetry arrival, worst per run: 1.5 to 2.0 s.

## Wider battery on the released image, before the fleet roll

**Pass, 2026-12-07 08:51 to about 09:45 UTC.** Asked for by the operator before any lane with
real users moves: every chat shape and every job stage on the same four test lanes, on
`ghcr.io/carrara-labs/delta-harness:0.2.20`. **17 of 17 runs succeeded.**

- Chat lane: a plain chat, a people list, a company list, a report, and one Deep Sourcing run to
  its end (the sourcing link: 570 s, 563 rows fetched, 50 kept, complete at its target).
- Job lanes: research, alignment and a catch-up, calibration (brief, three turns, analysis), and
  sourcing in two turns with votes between. Sourcing is the stage neither gate had run.
- 447 tool results, 1 tool error (the app refusing a wrong save; the agent corrected it in 32 s).
  No error event, no run ended on a limit, no fallback. One model retry: no response headers
  within 30 s, retried once.
- No app call near 60 s. The longest, 28.8 s, was the data provider's own wait. Telemetry
  arrival: 1.9 s at the 90th percentile, 2.7 s at worst.
- Four compactions. The summaries left out 46 identifiers and the engine appended all 46. Each
  was followed by one low-cache call, then recovery.
- Against the same run families on 0.2.17 (the fleet, 2 to 6 December): cache share of main-loop
  input 90 to 95% against 89 to 95% on the job families; steps and cost per run in range.
- Seven reflections, none kept a note. On the fleet 15 of 167 keep one, so none in seven clean
  runs is expected.

Not exercised by this battery: the step-limit hand-back and the self-file rewrite, because no
run reached a limit and the lane's file is not full. Both were forced in the gate above.

## What was published

Release run 47669802640, 15:57 UTC: verify, four binaries, the container, the GitHub release and
npm all succeeded. npm was published by trusted publishing, with no stored token, on the first
try. The site was deployed after it and lists 0.2.20.
