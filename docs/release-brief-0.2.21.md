# Release brief - Harness 0.2.21

Status: **PREPARED 2026-12-10, not tagged.** The gate passed on the source image (build 912e7b1).

## What is in it

Gemini 4 Neon as an agent's main model through OpenRouter. No schema migration. Requests to
every other model and host are unchanged.

1. **Thought signatures are kept and sent back**, for Gemini models on OpenRouter only. A refused
   one costs one retry inside the call's own deadline.
2. **The session id goes to OpenRouter as `session_id`** for those models, so a conversation
   stays on one Google backend.
3. **A price and window for `gemini-4-neon`**, thinking tokens on `model.call`, effort `none` sent
   as `low`.
4. **Compaction and the size estimate leave signatures out of their sizing** and measure untouched
   turns as stored.

Setup and measurements: [gemini-4-neon.md](gemini-4-neon.md).

## Review

Three independent review rounds at the highest effort: 2 blocking and 3 advisory findings, then
5 advisory, then none. Every one fixed with a test that fails on the code before it. The
`session_id` change came after the last round; it is one field with its own test. 1,109 tests,
lint and typecheck clean.

## The gate

On real agents of the test and bench workspaces, from the source image, 10 December. **Pass.**

- 13 units on Neon (low, medium and high thinking) and 5 on Claude Opus 5.5 as the control, the
  same evening: plain chat asks, a people list, a written report, long sourcing searches, and one
  research step of a job agent.
- No failed run, no error event and no retry once the lanes had a valid key. Every run closed
  with its own closing call.
- Chat lane logs: no refused signature, no malformed function call, no 400, 402 or 429.
- Two tool errors on Neon, both the app refusing a call, both known shapes.
- Cost metered by the engine against the gateway's own bill: $12.78 and $12.97.

Not exercised on a lane: the retry after a refused signature, because none was refused. It was
checked live through the engine's own provider code with an altered signature. The job lane's log
was not read before the lane was put back.

The commits after 912e7b1 change documentation and the version number only.

## For the operator

- Set `DELTA_REASONING_EFFORT` on a Gemini lane. Unset, Gemini 4 thinks at `high`.
- To move a lane from Claude on Anthropic's API, OpenRouter has to be the primary provider.
- The first call of each run pays full price for its prompt until Google's cache control arrives
  (announced for 12 January 2027).

## Rollback

Swap the image back to 0.2.20. No migration. A signature stored by 0.2.21 sits in the message
row as a field 0.2.20 does not know and passes on; checked live, a conversation started on
0.2.21 continues on 0.2.20 through OpenRouter, on Neon and on Claude.
