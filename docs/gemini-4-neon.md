# Gemini 4 Neon on Delta

How to run Google's Gemini 4 Neon as an agent's main model, what Delta does for it, and what to
expect. Everything here was checked live on 10 December 2026 against Google's developer docs,
OpenRouter's docs and real calls. Where a fact comes from a single outside report it says so.

## The supported route: OpenRouter

Delta reaches Neon through OpenRouter's Chat Completions API. That is the route tested here.

- **Google's own API** (generateContent or Interactions) needs a wire Delta does not have yet.
- **Google's OpenAI-compatible endpoint** is in beta, and its docs do not say how it carries
  thought signatures. It is untested; do not use it for agents.

Through OpenRouter, a request goes to one of two Google backends, Vertex AI or AI Studio. Their
thought signatures are not interchangeable, so Delta keeps each conversation on one of them
(below).

## The configuration

```dotenv
OPENROUTER_API_KEY=your-key
DELTA_MODEL_PRIMARY=google/gemini-4-neon
# Set it. Unset, Neon thinks at its default, high: about three times the thinking of low.
DELTA_REASONING_EFFORT=medium
# Only for xhigh: one hard step can think for over three minutes (default 600000).
# DELTA_MODEL_TIMEOUT_MS=900000
```

Leave out sampling settings and any per-step output cap; Delta sends neither for this model.

**Switching a lane that runs Claude on Anthropic's API.** OpenRouter has to be the primary
provider. A model listed only on a `DELTA_PROVIDERS` entry is reached only when the primary
fails with an error worth failing over for (auth, rate limit, server error). Neon's id sent to
Anthropic's API is a plain 4xx, so the run would fail. Change only these:

- unset `MODEL_API`, which selects the Chat Completions wire;
- set `MODEL_BASE_URL=https://openrouter.ai/api/v1`;
- unset `MODEL_API_KEY` so `OPENROUTER_API_KEY` is used (a defined but empty one blocks it), or
  set it to the OpenRouter key;
- set `DELTA_MODEL_PRIMARY=google/gemini-4-neon` and `DELTA_REASONING_EFFORT`;
- unset `DELTA_MODEL_FALLBACKS` and `DELTA_PROVIDERS` if a failing Neon call must not be
  answered by another model.

`DELTA_STEP_MAX_TOKENS` is read only by the Anthropic wire, so it can stay. A
`DELTA_MODEL_PRICES` table without a Gemini row keeps the built-in price. The utility model now
goes through OpenRouter too.

## What Delta does for Gemini

| | |
|---|---|
| **Thought signatures** | Kept on each step and sent back unchanged on the next request, as Google requires. Without them Neon does not think between tool calls: 0 thinking tokens on 12 of 12 steps, against 9 to 36 with them. |
| **A refused signature** | Google checks every signature it is sent. A 400 on a request that carried them is retried once without them, inside the same deadline, and those signatures are not sent again. The run goes on, without the earlier steps' thinking. |
| **One backend per conversation** | The session id goes to OpenRouter as `session_id`, which keeps a conversation on one backend from its first request. Without it, OpenRouter pins only after a first cache hit. |
| **Effort** | `low`, `medium`, `high`, `xhigh` are passed through. `none` is sent as `low`, because Neon cannot stop thinking. |
| **Context size** | Signatures are left out of Delta's size estimate and of compaction's choices. They bill as about 30 tokens each but weigh about ten times that as text. Compaction puts them back on the turns it keeps. |
| **Cost** | Built-in price: $3 in, $15 out, $0.15 cached per million, window 1,048,576. Used whenever OpenRouter reports no cost. |
| **Telemetry** | `gen_ai.usage.reasoning_tokens` on every model call. It is part of the output tokens, not added to them. |

These apply only to Google's Gemini model ids (`google/gemini-...`, `gemini-...`) on
OpenRouter's own host. A proxy in front of OpenRouter opts in with `"reasoningDetails": true` on
its `DELTA_PROVIDERS` entry. Every other model and host gets the same requests as before.

## Parameters

**Effort.** One hard scheduling puzzle, run several times at each level:

| Level | Thinking tokens | Cost | Time to answer | Answer |
|---|---|---|---|---|
| `low` | about 2,300 | $0.035 | not timed | same at every level |
| `medium` | about 3,400 | $0.052 | 31 s | |
| `high` (the default) | about 6,500 | $0.10 | 62 s | |
| `xhigh` | about 21,000 | $0.32 | 188 s | |

A tool step thinks much less: 20 to 130 tokens at medium in the tool loops tested. Which level
an agent needs is a bench question, not a default. Start at `medium` or `low`.

**Output cap.** Thinking counts against `max_tokens`. With 2,000 at `high` on that puzzle, every
token went to thinking and no answer came back (`finish_reason: length`). Delta sends no cap on
this wire, so OpenRouter's default for Gemini 4 applies (65,536).

**Verbosity.** Not supported by Neon on OpenRouter; a `verbosity` field is ignored. Outside
tests find Neon writes 2 to 9 times the output of Claude Opus. Ask for brevity in the
instructions.

**Temperature and top-p.** Google ignores them on Gemini 4 (a value out of range is a 400).
Delta sends none.

**Service tiers.** OpenRouter offers a flex tier at half price and a priority tier at 1.8 times.
Neither is used unless asked for, and Delta does not ask. Delta's built-in price is the standard
one.

**Streaming.** OpenRouter sends a keep-alive about twice a second while Neon thinks. The longest
silence measured, over a 188-second answer, was under one second. Delta's 60-second stall
watchdog is safe.

## Caching

Neon caches on its own; there is nothing to configure until Google's cache control arrives
(announced for 12 January 2027).

- **The later calls of one conversation:** 40 of 45 warm calls through Delta read the cache,
  92% of their input. Google bills the last 2,050 tokens of every request at the full rate.
- **A new conversation that shares only the system prompt:** 2 of 10 calls hit. Expect the first
  call of every run to pay full price for the whole prompt.
- **OpenRouter's `cache_control` marks:** no effect on Neon (6 of 7 hits with and without).
- **Signatures and the cache:** returning them did not change the hit rate (14 of 15 both ways).

Outside reports put Neon's hit rate at 85 to 91%, with misses after idle gaps. Google's staff say
there is no parameter that changes it.

## Known issues to expect

**Well established:**

- Cache misses: about one call in ten in a conversation, and most first calls of a conversation.
  Nothing to do until cache control.
- Signatures are not portable between Vertex and AI Studio (four independent reports). Delta's
  session id and its one retry cover this.
- Stripped or placeholder signatures degrade tool calls. Delta returns the real ones.
- At its default `high`, Neon is slow: 6 to 8 s to first token in one large report, with stalls
  of 15 to 47 s.

**Single reports:**

- An object parameter with no declared properties gave `MALFORMED_FUNCTION_CALL`; adding
  `additionalProperties: true` fixed it. Delta's own tools declare their properties; check the
  schemas of the MCP tools an agent is given.
- Empty replies (no text, no tool call) at very large contexts, about 213,000 tokens.
- A mid-stream 400 on tool arguments that are arrays of objects.

**Not found** in any report: runaway tool loops on Neon.

## How it was tested

Through Delta's own provider code on Neon:

- tool loops of six steps;
- parallel tool calls;
- a second user turn;
- a switch to and from Claude Sonnet mid-run;
- every effort level;
- an altered signature (refused, then recovered).

Through the full server with real file tools: two turns in one session at medium and high, with
and without forced compaction, all with right answers. Claude Sonnet on the same build behaves
as on the previous release.
