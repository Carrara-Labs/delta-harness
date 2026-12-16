# Release brief - Harness 0.2.21

Status: **RELEASE CANDIDATE c97ad51, 2026-12-16, not tagged.** Nic chose to publish before the
OpenAI Foundation workspace moves to GPT-6.3. Neon gate passed on 912e7b1 (10 December); the
GPT-6.3 gate is the bench, below.

## What is in it

Gemini 4 Neon as an agent's main model through OpenRouter, and GPT-6.3 Astra on OpenAI's own API.
No schema migration. Anthropic and OpenRouter requests for other models are unchanged.

1. **Thought signatures are kept and sent back**, for Gemini models on OpenRouter only. A refused
   one costs one retry inside the call's own deadline.
2. **The session id goes to OpenRouter as `session_id`** for those models, so a conversation
   stays on one Google backend.
3. **A price and window for `gemini-4-neon`**, thinking tokens on `model.call`, effort `none` sent
   as `low`.
4. **Compaction and the size estimate leave signatures out of their sizing** and measure untouched
   turns as stored.

5. **GPT-6.2+ on api.openai.com: the system prompt is the first `developer` message.** OpenAI
   appends top-level `instructions` after the input and never caches them; a tool loop on 6.3 went
   from 0 cached to 99%.
6. **On api.openai.com the prompt cache key is a hash of model and system prompt**, not the
   session, so a new run's first call is warm (0 of 8,178 read before, 8,153 after; any model on
   that host).
7. **A price for `gpt-6.3-astra`**, thinking tokens on the Responses wire and on utility calls,
   effort `none` and `minimal` sent as `low` to GPT-6.
8. **`MODEL_API_KEY_ENV`** names the variable that holds the primary key, failing closed.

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

GPT-6.3, 16 December, bench lanes on source images: a smoke on gpt63-5329e5f (one Chat ask, 7
calls, 0 errors, 95%+ cached from step 2), then Aperture's round 1 (20 runs, low, medium, high and
Opus control: 0 tool errors, no asks back). **Pending before the tag:** on gpt63-c97ad51, two Chat
asks in a row on one lane, the second's first call mostly cached.

## For the operator

- Set `DELTA_REASONING_EFFORT` on a Gemini lane. Unset, Gemini 4 thinks at `high`.
- To move a lane from Claude on Anthropic's API, OpenRouter has to be the primary provider.
- The first call of each run pays full price for its prompt until Google's cache control arrives
  (announced for 12 January 2027).
- GPT-6.3 Astra: `MODEL_API=responses`, `MODEL_BASE_URL=https://api.openai.com/v1`,
  `DELTA_MODEL_PRIMARY=gpt-6.3-astra`, an effort of `low`, `medium` or `high`, and
  `DELTA_UTILITY_MODEL=gpt-5.6-luna` (a Claude utility id is skipped on a Responses-only lane, so
  summaries would run on Astra). `MODEL_API_KEY_ENV=OPENAI_API_KEY` lets a lane keep its Anthropic
  key and switch back by unsetting it.

## Rollback

Swap the image back to 0.2.20. No migration. A signature stored by 0.2.21 sits in the message
row as a field 0.2.20 does not know and passes on; checked live, a conversation started on
0.2.21 continues on 0.2.20 through OpenRouter, on Neon and on Claude.
