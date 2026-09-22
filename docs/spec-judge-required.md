# Spec: the judge as a required parameter of a large fetch (judge lane, slice 2c)

Status: draft for codex, 2026-09-17. Nic's direction: when the agent fetches a large list
(Fiber people-search, nlp-search, company-search, bulk profile), a judge must be present, a
default one that can be tweaked, as part of the tool's parameters, not optional.

## Why

Offered as a tool three ways (a policy bullet, a per-page cue, a one-call default recipe)
across eleven bench steps, the agent never chose to screen a page it already had in context.
Tag mode (built) screens every qualifying page with the shelf's default question, without a
choice, but the agent's own context never enters the judgment. Requiring the judge on the
fetch itself does both: the agent states its judgment when it knows the ask and before it
sees a row, and the harness applies it to what comes back.

## Shape (harness only, no gateway change)

`judge.json` policy gains `require`:

```json
"fiber_rows": {
  "on": "tool.result", "tool": "aperture__fiber_call", "mode": "tag",
  "require": {
    "when": { "arg": "operation", "matches": ["people-search", "nlp-search/run", "company-search", "kitchen-sink/bulk/profile"] },
    "arg": "judge",
    "default": "fits"
  },
  "...": "rows, row_fields, ask, questions, threshold as today"
}
```

1. **Schema amendment.** For the named tool, the harness amends the tool spec the model sees:
   a `judge` property, `{recipe: string, questions?: {...}, threshold?: number,
   judge_fields?: [...]}`, documented in one sentence ("required on large list fetches: name
   a shelf recipe, or start from one and add questions for this ask"). It is listed in the
   schema's `required` only when the `when` condition can be expressed statically; otherwise
   the requirement is enforced at call time (2). The spine cost is one property.
2. **Enforcement at call time.** When the call's arguments satisfy `when` and carry no `judge`,
   the call is refused with a tool error naming what to pass, including the default
   (`{"judge": {"recipe": "fits"}}`), and never forwarded. Nothing is fetched, nothing is
   billed. A call outside `when` passes untouched.
3. **Strip and forward.** `judge` is removed from the arguments before the call reaches the
   MCP tool (the gateway never sees it). The journal stores the executed arguments WITH
   `judge` (what the agent decided), the forwarded arguments without it.
4. **Judge and tag.** The result is judged as in tag mode, with the per-call judgment: the
   recipe loaded through the shelf's admission (promoted or the run's own draft), the agent's
   `questions` / `threshold` / `judge_fields` replacing the recipe's keys wholesale (as the
   tool does), revalidated against the current rails; the verdict spliced into the head of the
   result exactly as tag mode does (lossless, indices only, bounded, never over the cap).
   `judge.decision` carries `origin: "require"`, the recipe, its status, `recipe_adapted`,
   and `effective_hash`.
5. **Save.** `judge.save` on the fetch is not offered; the agent saves a judgment that
   worked through the `judge` tool as today (`save` after a decided run). A judgment used on
   a required fetch is recorded by hash, so a good one can be promoted from telemetry.

## Rules for when a judge is required (operator-owned)

By tool and operation (`when`), never by the model. Optionally `min_rows` on the result: a
page under it is tagged only if the judgment was supplied, never refused (a count call or a
ten-row lookup goes through). The default recipe must be promoted (boot refuses otherwise).

## What it must not do

Change a byte of the rows; run when egress is off; let a `judge` argument widen the rails
(fields outside the allowlist, more than 8 questions, a recipe not admitted for this run);
bill a refused call; re-judge a replayed journal row; delay the call by more than the judge's
bounded deadline.

## Tests

Schema amended only for the named tool; refusal names the default; strip before forward
(the MCP tool never sees `judge`); journal keeps the agent's decision; tag on the result with
the per-call questions; adaptation recorded; rails hold against a widening `judge` argument;
a call outside `when` untouched; replay never re-judges.

## Read

Same six-chain battery on lane b: refusals per step (does the agent supply the judge on the
first try), recipe adapted rate and what it adds, matched/rejected/unknown, fiber_read after,
turns and $ per step, the saved list against the first battery.

## Codex design round 1 (consult 34): what changes before the build

1. **Amend the tool definition, not the prompt.** The `judge` property is added to the named
   tool's `ToolDef` at registration and on every MCP reconnect, deterministically and
   independent of the ask, before `toolSpecs → estimateTokens → tools_hash`, so the provider
   sees one stable amended schema and the cache holds. A tool that already has a `judge`
   property is a boot error (collision). The cost is tool-schema tokens; the spine text is
   untouched.
2. **No root `required`.** The requirement is conditional by operation, so it is enforced at
   call time only; the property description names the exact operations and the default
   example. A root `required` would break every call outside `when`.
3. **Refusal, never a silent default.** Nic's requirement is an explicit choice before the
   fetch; auto-filling recreates tag mode. Presence, recipe admission and overrides are
   validated BEFORE forwarding; a refused call fetches nothing and judges nothing (the model
   turn itself still costs, and the read counts repair turns). `min_rows` is dropped: the row
   count is unknown before the fetch; count and small-lookup exemptions are expressed on
   trusted request arguments (operation, `pageSize`).
4. **Journal semantics.** `journal.args` keeps the agent's full intent, `judge` included; the
   forwarded copy is stripped separately. The EFFECTIVE definition (not just its hash) is
   persisted with the call, so a pending call recovers and a good adapted judgment can be
   promoted later from the record. Note: the completion upsert does not update `args` today,
   despite its comment; the intent row written at dispatch is what stands.
5. **Replay and retry.** A completed journal row is checked BEFORE any recipe loading or
   validation and replayed unchanged. Idempotency of the underlying tool is preserved (the name
   heuristic makes `fiber_call` non-idempotent already). A crash before the checkpoint keeps
   the existing interrupted-call behaviour: not exactly-once. The research loop's direct
   `execute` path is excluded from the guarantee explicitly (research children do not get the
   amended tool).
6. **One validator, one set of rails.** The `judge` argument goes through the standalone
   tool's parser and field validation (nested keys allowlisted, fields against the resolved
   tool, question dependencies, counts, the shared durable spend, cancellation, deadline);
   source, ask extraction, row paths and kind stay bound to the harness policy. Boot loads and
   validates the promoted default's FILE, not only its name. Egress off or lane disabled: the
   requirement is off with the lane (the amendment is not applied), never a refusal the agent
   cannot satisfy. Admission for a per-fetch judgment: promoted recipes and this run's own
   drafts only, whatever `drafts` says for the standalone tool.
7. **One verdict classifier.** Tag mode's "rejected = below every threshold" is an ANY rule
   for several questions and skips the evidence check; the standalone tool defaults to ALL,
   honours `combine`, and treats missing or clipped evidence as unknown. Before required mode
   ships, tag mode moves onto the standalone classifier (indices from it, then the lossless
   splice), and a replaced question set drops inherited `combine` ids. Single-question
   policies (the bench today) are unaffected.
8. **The read.** Required mode is compared against automatic tag mode with the identical
   recipe, rails and inputs on the same chains, never against the optional-tool runs. Judge
   attempts and VISIBLE tags are both counted (a block over the cap is a skip).
   `recipe_adapted` is split into "keys present" and "semantically different from the
   recipe". Refusal turns, kind and shape skips, fetch volume and backend drift are reported
   per step.

## As built (2026-09-17, consults 37 to 39)

`policy.require {when: {arg, matches[]}, unless?: {arg, lte}, arg, default}` where `arg`s are
dot paths into the call's arguments (`endpoint`, `body.pageSize`). Mode `tag` only; the file
needs an enabled tool section and a promoted default, and boot loads the default through the
shelf, checks its pin and validates it for the policy's tool before the requirement is
advertised. `withRequiredJudge` amends the tool definition at registration (builtins, and MCP
servers through the registry's decorate hook on connect and reconnect, all-or-nothing); no
root `required`. The run loop validates the judgment before the fetch (`parsePerCallJudgment`:
promoted recipe or the run's own draft, keys replaced wholesale, a replaced question set drops
the recipe's combine, fields filled from the allowlist when absent, revalidated against the
rails), records `judge.require` with the effective definition before the fetch, refuses with
the default named, and tags the result with the per-call policy (combine honoured, rows
clamped to the tool rails, the tool deadline). The journal keeps the agent's intent; the tool
receives the stripped call; a refused call is not judged. `recipe_adapted` means the
judgment differs from the recipe. Research children never see the amendment.

## 2026-09-22 additions (see spec-judge-generic.md)

Providers are pluggable (`provider: {kind: typesafe | chat}` in judge.json, plus a no-model lane
for checks-only policies); `mode: "filter"` removes rejected rows and keeps the untouched result in
an engine-owned file; `derive` and `checks` compute values and decide rules in code beside the
questions; verdicts are three-state per gate with an optional `reject` cutoff; recipes, the tool
and the required-fetch parameter all carry `derive`, `checks` and `reject`. The cookbook
(`docs/cookbook-judge.md`) is the operator's entry point.
