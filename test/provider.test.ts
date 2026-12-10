import { afterAll, describe, expect, test } from "bun:test";
import {
  anthropicSupportsFast,
  anthropicUsesAdaptive,
  type ChatMsg,
  carriesReasoningDetails,
  chat,
  chatVia,
  FAST_MODE_BETA,
  normalizeEffort,
  type ProviderConfig,
  refusedDetailsCount,
  warmupWire,
} from "../src/provider";

describe("normalizeEffort", () => {
  test("normalizes case/space and passes ANY non-empty value through (the model is the authority)", () => {
    expect(normalizeEffort("high")).toBe("high");
    expect(normalizeEffort(" Medium ")).toBe("medium");
    expect(normalizeEffort("MINIMAL")).toBe("minimal");
    expect(normalizeEffort("none")).toBe("none");
    expect(normalizeEffort("xhigh")).toBe("xhigh");
    // Pass-through: an unrecognized/future tier is NOT gated — it reaches the model, which 4xxs
    // if it doesn't support it (error-as-value). Only empty/non-string → undefined (send nothing).
    expect(normalizeEffort("ultra")).toBe("ultra");
    expect(normalizeEffort("")).toBeUndefined();
    expect(normalizeEffort(undefined)).toBeUndefined();
    expect(normalizeEffort(5)).toBeUndefined();
  });
});

// Scriptable mock of an OpenAI-compatible /chat/completions endpoint.
let script: (callCount: number, body: Record<string, unknown>) => Response = () => sse();
let calls = 0;
let lastHeaders: Headers | undefined;
const server = Bun.serve({
  port: 0,
  fetch: async (req) => {
    calls++;
    lastHeaders = req.headers;
    return script(calls, (await req.json()) as Record<string, unknown>);
  },
});
afterAll(() => server.stop());

function cfg(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    baseUrl: `http://localhost:${server.port}/v1`,
    apiKey: "test",
    models: ["test/a"],
    maxRetries: 1,
    ...overrides,
  };
}

function sse(...chunks: unknown[]): Response {
  const body = `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function reset(fn: typeof script) {
  calls = 0;
  script = fn;
}

const delta = (d: Record<string, unknown>, finish: string | null = null) => ({
  choices: [{ delta: d, finish_reason: finish }],
});

describe("provider streaming", () => {
  test("assembles text deltas and captures usage incl. cost + cache", async () => {
    reset(() =>
      sse(delta({ content: "Hel" }), delta({ content: "lo" }, "stop"), {
        choices: [],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          total_tokens: 120,
          cost: 0.0042,
          prompt_tokens_details: { cached_tokens: 80 },
        },
      }),
    );
    const result = await chat(cfg(), { messages: [{ role: "user", content: "hi" }] });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.message.content).toBe("Hello");
    expect(result.usage).toEqual({
      input: 100,
      output: 20,
      cacheRead: 80,
      cacheWrite: 0, // openai-wire prompt_tokens is already gross; no separate creation field
      total: 120,
      costUsd: 0.0042,
    });
    expect(result.finishReason).toBe("stop");
  });

  // Google requires a thought signature back with the first function call of every step.
  // OpenRouter carries it as `reasoning_details`. Live, 2026-12-10: with the field dropped,
  // Gemini 4 Neon spent 0 thinking tokens on 12 of 12 follow-up steps of a tool loop.
  describe("Gemini's reasoning details through OpenRouter", () => {
    const orUrl = `http://localhost:${server.port}/openrouter.ai/v1`;
    const stepOne = () =>
      sse(
        delta({
          reasoning_details: [
            {
              type: "reasoning.encrypted",
              data: "AAAA",
              format: "google-gemini-v1",
              id: "call_1",
              index: 0,
            },
          ],
        }),
        // A second piece of the same block: its data is joined, its type is not.
        delta({ reasoning_details: [{ type: "reasoning.encrypted", data: "BBBB", index: 0 }] }),
        delta({
          tool_calls: [{ index: 0, id: "call_1", function: { name: "lookup", arguments: "{}" } }],
        }),
        delta({}, "tool_calls"),
        {
          usage: {
            prompt_tokens: 100,
            completion_tokens: 30,
            completion_tokens_details: { reasoning_tokens: 21 },
          },
        },
      );

    test("kept as received, sent back unchanged, and thinking tokens are recorded", async () => {
      let second: Record<string, unknown> = {};
      reset((n, body) => {
        if (n === 1) return stepOne();
        second = body;
        return sse(delta({ content: "done" }, "stop"));
      });
      const c = cfg({
        baseUrl: orUrl,
        reasoningDetails: true,
        models: ["google/gemini-4-neon"],
        maxRetries: 0,
      });
      const first = await chat(c, { messages: [{ role: "user", content: "hi" }] });
      if (!first.ok) throw new Error(first.error);
      const details = [
        {
          type: "reasoning.encrypted",
          data: "AAAABBBB",
          format: "google-gemini-v1",
          id: "call_1",
          index: 0,
        },
      ];
      expect(first.message.reasoningDetails).toEqual(details);
      expect(first.usage.reasoning).toBe(21);
      await chat(c, {
        messages: [
          { role: "user", content: "hi" },
          first.message,
          { role: "tool", tool_call_id: "call_1", content: "{}" },
        ],
      });
      const sent = (second.messages as Array<Record<string, unknown>>)[1];
      expect(sent?.reasoning_details).toEqual(details);
      expect(sent?.reasoningDetails).toBeUndefined(); // the wire name only, never ours
    });

    const step = (id: string, data: string): ChatMsg[] => [
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id, type: "function", function: { name: "lookup", arguments: "{}" } }],
        reasoningDetails: [{ type: "reasoning.encrypted", data }],
      },
      { role: "tool", tool_call_id: id, content: "{}" },
    ];

    // Google validates a signature it is sent: live, one altered character was a 400.
    test("a refused signature costs one retry, not the run, and is not sent again", async () => {
      const bodies: Array<Record<string, unknown>> = [];
      reset((n, body) => {
        bodies.push(body);
        // The gateway's 400 does not say why; only a request that still carries the bad one fails.
        if (JSON.stringify(body.messages).includes("BAD1"))
          return new Response(JSON.stringify({ error: { message: "Provider returned error" } }), {
            status: 400,
          });
        return sse(delta({ content: `ok ${n}` }, "stop"));
      });
      const c = cfg({
        baseUrl: orUrl,
        reasoningDetails: true,
        models: ["google/gemini-4-neon"],
        maxRetries: 0,
      });
      const history: ChatMsg[] = [
        { role: "user", content: "hi" },
        ...step("call_1", "BAD1"),
        ...step("call_2", "GOOD2"),
      ];
      const r = await chat(c, { messages: history });
      expect(r.ok).toBe(true);
      expect(bodies).toHaveLength(2); // the refused request, then the same one with no signatures
      expect(JSON.stringify(bodies[1]?.messages)).not.toContain("reasoning_details");
      // From then on the refused ones stay out and no request is wasted on them; a signature
      // from a later step is carried as usual.
      const next = await chat(c, { messages: [...history, ...step("call_3", "NEW3")] });
      expect(next.ok).toBe(true);
      expect(bodies).toHaveLength(3);
      const sent = JSON.stringify(bodies[2]?.messages);
      expect(sent).not.toContain("BAD1");
      // The 400 did not say which signature it refused, so the other one that request carried
      // is set aside with it. The price is that step's thinking state, once.
      expect(sent).not.toContain("GOOD2");
      expect(sent).toContain("NEW3");
    });

    test("when the retry fails another way, that failure is the result", async () => {
      // The first request is refused; the retry without signatures meets a 503. Returning the
      // first 400 would hide a retriable outage as a terminal error.
      let n = 0;
      reset(() => {
        n++;
        return new Response(
          JSON.stringify({
            error: { message: n === 1 ? "Provider returned error" : "overloaded" },
          }),
          {
            status: n === 1 ? 400 : 503,
          },
        );
      });
      const c = cfg({
        baseUrl: orUrl,
        reasoningDetails: true,
        models: ["google/gemini-4-neon"],
        maxRetries: 0,
      });
      const r = await chat(c, {
        messages: [{ role: "user", content: "hi" }, ...step("call_5", "SIG5")],
      });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.status).toBe(503);
      // And nothing was learned about the signature: the next request carries it again.
      let seen = "";
      reset((_, body) => {
        seen = JSON.stringify(body.messages);
        return sse(delta({ content: "ok" }, "stop"));
      });
      await chat(c, { messages: [{ role: "user", content: "hi" }, ...step("call_5", "SIG5")] });
      expect(seen).toContain("SIG5");
    });

    test("the retry lives inside the call's own deadline: none is made with under a second left", async () => {
      let n = 0;
      reset(() => {
        n++;
        return new Response(JSON.stringify({ error: { message: "Provider returned error" } }), {
          status: 400,
        });
      });
      const c = cfg({
        baseUrl: orUrl,
        reasoningDetails: true,
        models: ["google/gemini-4-neon"],
        maxRetries: 0,
        timeoutMs: 800,
      });
      const r = await chat(c, {
        messages: [{ role: "user", content: "hi" }, ...step("call_6", "SIG6")],
      });
      expect(r.ok).toBe(false);
      expect(n).toBe(1);
    });

    test("the refusal memo is bounded as it grows, not only between refusals", async () => {
      reset((_, body) =>
        JSON.stringify(body.messages).includes("reasoning_details")
          ? new Response(JSON.stringify({ error: { message: "Provider returned error" } }), {
              status: 400,
            })
          : sse(delta({ content: "ok" }, "stop")),
      );
      const c = cfg({
        baseUrl: orUrl,
        reasoningDetails: true,
        models: ["google/gemini-4-neon"],
        maxRetries: 0,
      });
      // One refused request that carried 2,500 signatures.
      const many: ChatMsg[] = [{ role: "user", content: "hi" }];
      for (let i = 0; i < 2500; i++) many.push(...step(`m_${i}`, `MANY${i}`));
      expect((await chat(c, { messages: many })).ok).toBe(true);
      expect(refusedDetailsCount()).toBeLessThanOrEqual(2000);
    });

    test("only Google's Gemini ids on OpenRouter's own host qualify", () => {
      const or = { baseUrl: "https://openrouter.ai/api/v1" };
      expect(carriesReasoningDetails(or, "google/gemini-4-neon")).toBe(true);
      expect(carriesReasoningDetails(or, "gemini-4-neon")).toBe(true);
      // A name that merely contains the word is not a Gemini model.
      expect(carriesReasoningDetails(or, "acme/not-gemini-pro")).toBe(false);
      expect(carriesReasoningDetails(or, "anthropic/claude-sonnet-5")).toBe(false);
      // The hostname decides, not a path or a look-alike domain.
      for (const baseUrl of [
        "http://localhost:8080/openrouter.ai/v1",
        "https://openrouter.ai.attacker.test/v1",
        "https://example.com/v1?via=openrouter.ai",
        "https://generativelanguage.googleapis.com/v1beta/openai",
      ])
        expect(carriesReasoningDetails({ baseUrl }, "google/gemini-4-neon")).toBe(false);
      // A proxy in front of OpenRouter opts in itself, and can opt OpenRouter out.
      expect(
        carriesReasoningDetails(
          { baseUrl: "https://proxy.example/v1", reasoningDetails: true },
          "google/gemini-4-neon",
        ),
      ).toBe(true);
      expect(
        carriesReasoningDetails({ ...or, reasoningDetails: false }, "google/gemini-4-neon"),
      ).toBe(false);
    });

    test("a look-alike host gets no signature, kept or sent", async () => {
      // The path says openrouter.ai; the host is localhost. Nothing is kept from the stream...
      reset(() => stepOne());
      const lookalike = cfg({ baseUrl: orUrl, models: ["google/gemini-4-neon"], maxRetries: 0 });
      const r = await chat(lookalike, { messages: [{ role: "user", content: "hi" }] });
      if (!r.ok) throw new Error(r.error);
      expect(r.message.reasoningDetails).toBeUndefined();
      // ...and a stored one is not sent.
      let seen = "";
      reset((_, body) => {
        seen = JSON.stringify(body.messages);
        return sse(delta({ content: "ok" }, "stop"));
      });
      await chat(lookalike, {
        messages: [{ role: "user", content: "hi" }, ...step("call_7", "SIG7")],
      });
      expect(seen).not.toContain("SIG7");
      expect(seen).not.toContain("reasoning");
    });

    test("a 400 that is not about signatures is still an error, and nothing is forgotten", async () => {
      let n = 0;
      reset(() => {
        n++;
        return new Response(JSON.stringify({ error: { message: "bad tool schema" } }), {
          status: 400,
        });
      });
      const c = cfg({
        baseUrl: orUrl,
        reasoningDetails: true,
        models: ["google/gemini-4-neon"],
        maxRetries: 0,
      });
      const messages: ChatMsg[] = [{ role: "user", content: "hi" }, ...step("call_9", "KEEP9")];
      const r = await chat(c, { messages });
      expect(r.ok).toBe(false);
      expect(n).toBe(2); // one retry without them, no more
      // The signature was not the cause, so the next request carries it again.
      let seen = "";
      reset((_, body) => {
        seen = JSON.stringify(body.messages);
        return sse(delta({ content: "ok" }, "stop"));
      });
      await chat(c, { messages });
      expect(seen).toContain("KEEP9");
    });

    test("effort none becomes low: Gemini 4 cannot stop thinking", async () => {
      let seen: Record<string, unknown> = {};
      reset((_, body) => {
        seen = body;
        return sse(delta({ content: "ok" }, "stop"));
      });
      await chat(
        cfg({
          baseUrl: orUrl,
          reasoningDetails: true,
          models: ["google/gemini-4-neon"],
          maxRetries: 0,
        }),
        {
          messages: [{ role: "user", content: "hi" }],
          reasoningEffort: "none",
        },
      );
      expect(seen.reasoning).toEqual({ effort: "low" });
    });

    test("a Gemini conversation asks OpenRouter to keep it on one backend; others do not", async () => {
      const bodies: Array<Record<string, unknown>> = [];
      reset((_, body) => {
        bodies.push(body);
        return sse(delta({ content: "ok" }, "stop"));
      });
      const ask = { messages: [{ role: "user" as const, content: "hi" }], cacheKey: "sess_42" };
      await chat(
        cfg({
          baseUrl: orUrl,
          reasoningDetails: true,
          models: ["google/gemini-4-neon"],
          maxRetries: 0,
        }),
        ask,
      );
      await chat(
        cfg({
          baseUrl: orUrl,
          reasoningDetails: true,
          models: ["anthropic/claude-sonnet-5"],
          maxRetries: 0,
        }),
        ask,
      );
      expect(bodies[0]?.session_id).toBe("sess_42");
      expect(bodies[1]?.session_id).toBeUndefined();
    });

    test("another model on OpenRouter is left as it was", async () => {
      reset(() => stepOne());
      const r = await chat(
        cfg({
          baseUrl: orUrl,
          reasoningDetails: true,
          models: ["anthropic/claude-sonnet-5"],
          maxRetries: 0,
        }),
        {
          messages: [{ role: "user", content: "hi" }],
        },
      );
      if (!r.ok) throw new Error(r.error);
      expect(r.message.reasoningDetails).toBeUndefined();
    });

    test("a stored signature never reaches a host that is not OpenRouter", async () => {
      let seen: Record<string, unknown> = {};
      reset((_, body) => {
        seen = body;
        return sse(delta({ content: "ok" }, "stop"));
      });
      // A lane that fell over from OpenRouter to a direct endpoint mid-run.
      await chat(cfg({ models: ["gemini-4-neon"], maxRetries: 0 }), {
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } },
            ],
            reasoningDetails: [{ type: "reasoning.encrypted", data: "AAAA" }],
          },
          { role: "tool", tool_call_id: "call_1", content: "{}" },
        ],
      });
      const sent = (seen.messages as Array<Record<string, unknown>>)[1];
      expect(sent?.reasoning_details).toBeUndefined();
      expect(sent?.reasoningDetails).toBeUndefined();
      expect(sent?.tool_calls).toHaveLength(1);
    });
  });

  describe("reasoning effort maps per wire", () => {
    let seen: Record<string, unknown> = {};
    const capture = () => {
      seen = {};
      reset((_, body) => {
        seen = body;
        return sse(delta({ content: "ok" }, "stop"));
      });
    };
    const orUrl = `http://localhost:${server.port}/openrouter.ai/v1`; // includes the OR marker

    test("OpenRouter → unified reasoning.effort", async () => {
      capture();
      await chat(cfg({ baseUrl: orUrl, maxRetries: 0 }), {
        messages: [{ role: "user", content: "hi" }],
        reasoningEffort: "high",
      });
      expect(seen.reasoning).toEqual({ effort: "high" });
      expect(seen.reasoning_effort).toBeUndefined();
    });

    test("direct OpenAI-compatible → flat reasoning_effort", async () => {
      capture();
      await chat(cfg({ maxRetries: 0 }), {
        messages: [{ role: "user", content: "hi" }],
        reasoningEffort: "medium",
      });
      expect(seen.reasoning_effort).toBe("medium");
      expect(seen.reasoning).toBeUndefined();
    });

    test("Responses (subscription) → reasoning.effort", async () => {
      capture();
      await chat(cfg({ api: "responses", maxRetries: 0 }), {
        messages: [{ role: "user", content: "hi" }],
        reasoningEffort: "minimal",
      });
      expect(seen.reasoning).toEqual({ effort: "minimal" });
    });

    test("Responses (subscription) → xhigh passes straight through (gpt-5.x top tier)", async () => {
      capture();
      await chat(cfg({ api: "responses", maxRetries: 0 }), {
        messages: [{ role: "user", content: "hi" }],
        reasoningEffort: "xhigh",
      });
      expect(seen.reasoning).toEqual({ effort: "xhigh" });
    });

    test("Anthropic ≤4.5 (legacy) → thinking budget, max_tokens raised above it", async () => {
      capture();
      await chat(cfg({ api: "anthropic", models: ["claude-opus-4-5"], maxRetries: 0 }), {
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 4096,
        reasoningEffort: "high",
      });
      expect(seen.thinking).toEqual({ type: "enabled", budget_tokens: 16384 });
      expect(seen.max_tokens as number).toBeGreaterThan(16384); // room for the answer after thinking
      expect(seen.output_config).toBeUndefined();
    });

    test("A8: Anthropic 5.x/4.6+ → adaptive + output_config.effort (NO enabled), max_tokens headroom", async () => {
      for (const model of ["claude-opus-5", "claude-sonnet-4-6", "test/a"]) {
        capture();
        await chat(cfg({ api: "anthropic", models: [model], maxRetries: 0 }), {
          messages: [{ role: "user", content: "hi" }],
          maxTokens: 4096,
          reasoningEffort: "high",
        });
        expect(seen.thinking).toEqual({ type: "adaptive" });
        expect(seen.output_config).toEqual({ effort: "high" });
        // headroom: 4096 base + 16384 (high) so thinking can't truncate the answer at the default cap
        expect(seen.max_tokens).toBe(4096 + 16384);
      }
    });

    test("A8: adaptive effort aliases — none/minimal→low (never disabled) with low's headroom", async () => {
      // Headroom is keyed on the NORMALIZED wire effort, so none/minimal→low get low's 4096 budget
      // (not 0) — a default 4096 cap can't truncate the answer after thinking (codex R2 #2).
      for (const [effort, wire, maxTokens] of [
        ["none", "low", 4096 + 4096],
        ["minimal", "low", 4096 + 4096],
        ["xhigh", "xhigh", 4096 + 32768],
      ] as const) {
        capture();
        await chat(cfg({ api: "anthropic", models: ["claude-opus-5"], maxRetries: 0 }), {
          messages: [{ role: "user", content: "hi" }],
          maxTokens: 4096,
          reasoningEffort: effort,
        });
        // Always adaptive — never thinking:{type:"disabled"} (always-on models 400 on that).
        expect(seen.thinking).toEqual({ type: "adaptive" });
        expect(seen.output_config).toEqual({ effort: wire });
        expect(seen.max_tokens).toBe(maxTokens);
      }
    });

    test("A8: anthropicUsesAdaptive classifies real ids (incl. dated legacy slugs)", () => {
      for (const m of ["claude-opus-5", "claude-opus-4-8", "claude-sonnet-4-6", "claude-opus-4.8"])
        expect(anthropicUsesAdaptive(m)).toBe(true);
      for (const m of [
        "claude-opus-4-5",
        "claude-sonnet-4-5-20250929", // dated 4.5 — still enabled-only (threshold is 4.6)
        "claude-opus-4-1-20250805",
        "claude-opus-4-20250514", // dated Opus 4.0 — must NOT be read as minor 20250514
        "claude-3-7-sonnet",
      ])
        expect(anthropicUsesAdaptive(m)).toBe(false);
      expect(anthropicUsesAdaptive("some-proxy-alias")).toBe(true); // unknown → modern default
    });

    test("A9: native wire normalizes model id (strip prefix + dots→dashes)", async () => {
      capture();
      await chat(cfg({ api: "anthropic", models: ["anthropic/claude-opus-4.8"], maxRetries: 0 }), {
        messages: [{ role: "user", content: "hi" }],
      });
      expect(seen.model).toBe("claude-opus-4-8"); // primary and fallback both normalize here
    });

    test("no effort → no reasoning field on any wire (provider default)", async () => {
      capture();
      await chat(cfg({ maxRetries: 0 }), { messages: [{ role: "user", content: "hi" }] });
      expect(seen.reasoning).toBeUndefined();
      expect(seen.reasoning_effort).toBeUndefined();
      expect(seen.thinking).toBeUndefined();
    });
  });

  describe("fast mode (Anthropic speed wire)", () => {
    let seen: Record<string, unknown> = {};
    const capture = () => {
      seen = {};
      reset((_, body) => {
        seen = body;
        return sse(delta({ content: "ok" }, "stop"));
      });
    };

    test("speed:fast + beta header on a supporting model", async () => {
      capture();
      await chat(
        cfg({ api: "anthropic", models: ["claude-opus-5"], maxRetries: 0, speed: "fast" }),
        {
          messages: [{ role: "user", content: "hi" }],
        },
      );
      expect(seen.speed).toBe("fast");
      expect(lastHeaders?.get("anthropic-beta")).toBe(FAST_MODE_BETA);
    });

    test("unsupported model on the SAME config never sees the field (utility-lane safety)", async () => {
      capture();
      await chat(
        cfg({ api: "anthropic", models: ["claude-haiku-4-5"], maxRetries: 0, speed: "fast" }),
        { messages: [{ role: "user", content: "hi" }] },
      );
      expect("speed" in seen).toBe(false);
      expect(lastHeaders?.get("anthropic-beta")).toBeNull();
    });

    test("speed unset → wire unchanged (no field, no beta header)", async () => {
      capture();
      await chat(cfg({ api: "anthropic", models: ["claude-opus-5"], maxRetries: 0 }), {
        messages: [{ role: "user", content: "hi" }],
      });
      expect("speed" in seen).toBe(false);
      expect(lastHeaders?.get("anthropic-beta")).toBeNull();
    });

    test("composes with adaptive effort (fast + low thinking is the lab's cheapest arm)", async () => {
      capture();
      await chat(
        cfg({ api: "anthropic", models: ["claude-opus-5"], maxRetries: 0, speed: "fast" }),
        {
          messages: [{ role: "user", content: "hi" }],
          reasoningEffort: "low",
        },
      );
      expect(seen.speed).toBe("fast");
      expect(seen.thinking).toEqual({ type: "adaptive" });
      expect(seen.output_config).toEqual({ effort: "low" });
    });

    test("anthropicSupportsFast is a hard allowlist (Opus 5 / 4.8 only)", () => {
      for (const m of ["claude-opus-5", "claude-opus-4-8", "claude-opus-5-20260601"])
        expect(anthropicSupportsFast(m)).toBe(true);
      for (const m of ["claude-opus-4-7", "claude-opus-4-5", "claude-sonnet-5", "claude-haiku-4-5"])
        expect(anthropicSupportsFast(m)).toBe(false);
    });

    test("usage.speed echoed by the server lands on the result", async () => {
      reset(() =>
        sse(
          { type: "message_start", message: { usage: { input_tokens: 10, speed: "fast" } } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
          {
            type: "message_delta",
            usage: { output_tokens: 5 },
            delta: { stop_reason: "end_turn" },
          },
        ),
      );
      const r = await chat(
        cfg({ api: "anthropic", models: ["claude-opus-5"], maxRetries: 0, speed: "fast" }),
        { messages: [{ role: "user", content: "hi" }] },
      );
      expect(r.ok).toBe(true);
      if (!r.ok) throw new Error("unreachable");
      expect(r.usage.speed).toBe("fast");
    });
  });

  test("assembles fragmented tool calls (id arriving late, args split)", async () => {
    reset(() =>
      sse(
        delta({
          tool_calls: [{ index: 0, id: "call_a", function: { name: "add", arguments: "" } }],
        }),
        delta({ tool_calls: [{ index: 0, function: { arguments: '{"a":2,' } }] }),
        delta({ tool_calls: [{ index: 1, function: { name: "note", arguments: '{"x":' } }] }),
        delta({ tool_calls: [{ index: 0, function: { arguments: '"b":3}' } }] }),
        delta(
          { tool_calls: [{ index: 1, id: "call_b", function: { arguments: "1}" } }] },
          "tool_calls",
        ),
      ),
    );
    const result = await chat(cfg(), { messages: [{ role: "user", content: "go" }] });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.message.tool_calls).toEqual([
      { id: "call_a", type: "function", function: { name: "add", arguments: '{"a":2,"b":3}' } },
      { id: "call_b", type: "function", function: { name: "note", arguments: '{"x":1}' } },
    ]);
    expect(result.finishReason).toBe("tool_calls");
  });

  test("retries a 500 then succeeds", async () => {
    reset((n) =>
      n === 1 ? new Response("boom", { status: 500 }) : sse(delta({ content: "ok" }, "stop")),
    );
    const result = await chat(cfg(), { messages: [{ role: "user", content: "hi" }] });
    expect(result.ok).toBe(true);
    expect(calls).toBe(2);
  });

  test("does not retry a 400, returns normalized error as value", async () => {
    reset(() =>
      Response.json({ error: { message: "bad request: no such model" } }, { status: 400 }),
    );
    const result = await chat(cfg(), { messages: [{ role: "user", content: "hi" }] });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.status).toBe(400);
    expect(result.error).toBe("bad request: no such model");
    expect(calls).toBe(1);
  });

  test("fails over to the next model after retries exhaust", async () => {
    reset((_n, body) =>
      body.model === "test/a"
        ? new Response("down", { status: 503 })
        : sse(delta({ content: "b!" }, "stop")),
    );
    const result = await chat(cfg({ models: ["test/a", "test/b"], maxRetries: 0 }), {
      messages: [{ role: "user", content: "hi" }],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.model).toBe("test/b");
  });

  test("mid-stream error chunk becomes ok:false, never a throw", async () => {
    reset(() => sse(delta({ content: "par" }), { error: { message: "provider melted" } }));
    const result = await chat(cfg({ maxRetries: 0 }), {
      messages: [{ role: "user", content: "hi" }],
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error).toBe("provider melted");
  });

  test("abort surfaces as aborted, not an error to retry", async () => {
    reset(() => sse(delta({ content: "never" }, "stop")));
    const ac = new AbortController();
    ac.abort();
    const result = await chat(cfg(), {
      messages: [{ role: "user", content: "hi" }],
      signal: ac.signal,
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.aborted).toBe(true);
  });
});

// Anthropic-wire SSE (typed events; the parser reads only `data:` lines, no [DONE]).
function asse(...events: unknown[]): Response {
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

describe("reasoning capture (onReasoningDelta)", () => {
  test("OpenAI-compat: reasoning_content + reasoning stream to onReasoningDelta, not content", async () => {
    reset(() =>
      sse(
        delta({ reasoning_content: "let me " }),
        delta({ reasoning: "think… " }),
        delta({ content: "Answer" }, "stop"),
      ),
    );
    const reasoning: string[] = [];
    const result = await chat(cfg({ maxRetries: 0 }), {
      messages: [{ role: "user", content: "hi" }],
      onReasoningDelta: (t) => reasoning.push(t),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(reasoning.join("")).toBe("let me think… ");
    expect(result.message.content).toBe("Answer"); // reasoning never leaks into the answer
  });

  test("Anthropic native: thinking_delta streams, signature_delta is ignored", async () => {
    reset(() =>
      asse(
        { type: "message_start", message: { usage: { input_tokens: 10 } } },
        { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "pon" } },
        { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "der" } },
        { type: "content_block_delta", delta: { type: "signature_delta", signature: "SIG==" } },
        { type: "content_block_delta", delta: { type: "text_delta", text: "Hi" } },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
        { type: "message_stop" },
      ),
    );
    const reasoning: string[] = [];
    const result = await chat(cfg({ api: "anthropic", maxRetries: 0 }), {
      messages: [{ role: "user", content: "hi" }],
      onReasoningDelta: (t) => reasoning.push(t),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(reasoning.join("")).toBe("ponder"); // signature was not captured
    expect(result.message.content).toBe("Hi");
  });

  // The parity guarantee: reasoning must NOT set the `emitted` failover guard. A stream that
  // emits reasoning then truncates pre-answer must still be retriable — if reasoning poisoned
  // the guard, chat() would refuse the retry and return the truncation error instead.
  test("reasoning does not poison failover — a reasoning-then-truncate stream still retries", async () => {
    // Raw stream with NO [DONE] and NO finish_reason → the parser sees a truncated stream
    // ("stream ended before completion", retriable). If reasoning had set `emitted`, chat()'s
    // poisoned guard would refuse this retry.
    const truncated = () =>
      new Response(
        `data: ${JSON.stringify(delta({ reasoning_content: "thinking, no answer…" }))}\n\n`,
        {
          headers: { "content-type": "text/event-stream" },
        },
      );
    reset((n) => (n === 1 ? truncated() : sse(delta({ content: "recovered" }, "stop"))));
    const reasoning: string[] = [];
    const result = await chat(cfg({ maxRetries: 1 }), {
      messages: [{ role: "user", content: "hi" }],
      onReasoningDelta: (t) => reasoning.push(t),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(calls).toBe(2); // it retried — reasoning did not mark the turn as emitted
    expect(result.message.content).toBe("recovered");
  });
});

// ── 0.2.5 speed-lab batch: stall containment + retry visibility ─────────────────

describe("first-byte deadline (the resume-stall killer)", () => {
  // A socket that accepts and never sends headers is exactly what a dead-after-resume
  // keep-alive connection looks like. Pre-0.2.5 nothing bounded this phase but the
  // 600s absolute cap — field data: ~300s of silent turn-1 stall.
  const hang = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
  afterAll(() => hang.stop());

  test("a never-responding endpoint fails the attempt in ~firstByteMs, not the absolute cap", async () => {
    const t0 = performance.now();
    const result = await chat(
      {
        baseUrl: `http://localhost:${hang.port}/v1`,
        apiKey: "test",
        models: ["test/a"],
        maxRetries: 0,
        firstByteMs: 300,
        streamIdleMs: 5_000,
        timeoutMs: 60_000,
      },
      { messages: [{ role: "user", content: "hi" }] },
    );
    const wall = performance.now() - t0;
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error).toContain("before first token");
    expect(wall).toBeLessThan(3_000); // bounded by firstByteMs (+ jittered overhead), not 60s
  });

  test("firstByteMs stands alone: streamIdleMs:0 must NOT disable it (codex decoupling)", async () => {
    const t0 = performance.now();
    const result = await chat(
      {
        baseUrl: `http://localhost:${hang.port}/v1`,
        apiKey: "test",
        models: ["test/a"],
        maxRetries: 0,
        firstByteMs: 200,
        streamIdleMs: 0,
        timeoutMs: 5_000,
      },
      { messages: [{ role: "user", content: "hi" }] },
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error).toContain("no response headers within 200ms");
    expect(performance.now() - t0).toBeLessThan(2_000);
  });

  test("firstByteMs:0 + streamIdleMs:0 leaves only the absolute cap (explicit opt-out)", async () => {
    const t0 = performance.now();
    const result = await chat(
      {
        baseUrl: `http://localhost:${hang.port}/v1`,
        apiKey: "test",
        models: ["test/a"],
        maxRetries: 0,
        firstByteMs: 0,
        streamIdleMs: 0,
        timeoutMs: 800,
      },
      { messages: [{ role: "user", content: "hi" }] },
    );
    expect(result.ok).toBe(false);
    expect(performance.now() - t0).toBeGreaterThan(700);
  });
});

describe("retry visibility (onRetry observer)", () => {
  test("fires once per failed attempt with attempt numbers, then success still lands", async () => {
    reset((n) =>
      n <= 2
        ? new Response("overloaded", { status: 529 })
        : sse(delta({ content: "recovered" }, "stop")),
    );
    const seen: Array<{ attempt: number; status?: number; nextDelayMs: number }> = [];
    const result = await chat(cfg({ maxRetries: 2, label: "primary" }), {
      messages: [{ role: "user", content: "hi" }],
      onRetry: (i) =>
        seen.push({
          attempt: i.attempt,
          ...(i.status !== undefined ? { status: i.status } : {}),
          nextDelayMs: i.nextDelayMs,
        }),
    });
    expect(result.ok).toBe(true);
    expect(seen.map((s) => s.attempt)).toEqual([1, 2]);
    expect(seen.every((s) => s.status === 529)).toBe(true);
    expect(seen.every((s) => s.nextDelayMs > 0)).toBe(true); // both were retried, not exhausted
  });

  test("terminal failure of the last model is NOT reported as a retry (nothing follows)", async () => {
    reset(() => new Response("boom", { status: 500 }));
    const seen: string[] = [];
    const result = await chat(cfg({ maxRetries: 1 }), {
      messages: [{ role: "user", content: "hi" }],
      onRetry: (i) => seen.push(i.kind),
    });
    expect(result.ok).toBe(false);
    expect(seen).toEqual(["retry"]); // attempt 1 retried; attempt 2's failure is terminal — silent
  });

  test("moving to the NEXT model reports kind next_model with no sleep", async () => {
    reset(() => new Response("boom", { status: 500 }));
    const seen: Array<{ kind: string; model: string; nextDelayMs: number }> = [];
    const result = await chat(cfg({ maxRetries: 0, models: ["test/a", "test/b"] }), {
      messages: [{ role: "user", content: "hi" }],
      onRetry: (i) => seen.push({ kind: i.kind, model: i.model, nextDelayMs: i.nextDelayMs }),
    });
    expect(result.ok).toBe(false);
    expect(seen).toEqual([{ kind: "next_model", model: "test/a", nextDelayMs: 0 }]);
  });

  test("provider failover reports kind next_provider from chatVia, and a throwing observer never breaks the call", async () => {
    reset((n) =>
      n <= 1 ? new Response("boom", { status: 500 }) : sse(delta({ content: "ok" }, "stop")),
    );
    const seen: string[] = [];
    const result = await chatVia(
      [cfg({ maxRetries: 0, label: "primary" }), cfg({ maxRetries: 0, label: "backup" })],
      {
        messages: [{ role: "user", content: "hi" }],
        onRetry: (i) => {
          seen.push(i.kind);
          throw new Error("observer bug"); // must never affect execution
        },
      },
    );
    expect(result.ok).toBe(true);
    expect(seen).toEqual(["next_provider"]);
  });
});

describe("warmupWire", () => {
  const live = Bun.serve({ port: 0, fetch: () => new Response(null, { status: 405 }) });
  afterAll(() => live.stop());

  test("resolves against live and dead origins without throwing", async () => {
    const t0 = performance.now();
    await warmupWire([
      { baseUrl: `http://localhost:${live.port}/v1`, apiKey: "x", models: ["m"] },
      { baseUrl: "http://127.0.0.1:1/v1", apiKey: "x", models: ["m"] }, // connection-refused origin
    ]);
    // dead origin fails fast (ECONNREFUSED), live origin answers — never hangs, never throws
    expect(performance.now() - t0).toBeLessThan(10_000);
  });
});

describe("prompt-cache retention (DELTA_CACHE_TTL)", () => {
  let seen: Record<string, unknown> = {};
  type Block = { cache_control?: unknown };
  type WireMsg = { content: Block[] };
  const capture = () => {
    seen = {};
    reset((_, body) => {
      seen = body;
      return sse(delta({ content: "ok" }, "stop"));
    });
  };
  const sys = { role: "system" as const, content: "spine" };
  const usr = { role: "user" as const, content: "hi" };

  test("openai-compat wire: 1h rides the stable system breakpoint only", async () => {
    capture();
    await chat(cfg({ models: ["anthropic/claude-opus-5"], maxRetries: 0, cacheTtl: "1h" }), {
      messages: [sys, usr],
    });
    const msgs = seen.messages as WireMsg[];
    expect(msgs[0]?.content[0]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(msgs[1]?.content[0]?.cache_control).toEqual({ type: "ephemeral" }); // rolling tail: default TTL
  });

  test("anthropic wire: 1h on the system prefix, rolling tail stays default", async () => {
    capture();
    await chat(
      cfg({ api: "anthropic", models: ["claude-opus-5"], maxRetries: 0, cacheTtl: "1h" }),
      {
        messages: [sys, usr],
      },
    );
    expect((seen.system as Block[])[0]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    const last = (seen.messages as WireMsg[]).at(-1)?.content.at(-1);
    expect(last?.cache_control).toEqual({ type: "ephemeral" });
  });

  test("unset: no ttl key anywhere (wire-identical to 0.2.4)", async () => {
    capture();
    await chat(cfg({ api: "anthropic", models: ["claude-opus-5"], maxRetries: 0 }), {
      messages: [sys, usr],
    });
    expect((seen.system as Block[])[0]?.cache_control).toEqual({ type: "ephemeral" });
  });
});

// An empty error body used to normalize to the literal string "(empty error body)", which names
// neither the failure nor a next step. It cost a live debugging detour when MODEL_BASE_URL was
// missing its version path and the host answered the POST with a bare 404. The status is on the
// result object, but the error STRING travels alone into logs, run rows and agent-visible text.
describe("empty provider error bodies diagnose themselves", () => {
  /** Drive one failing call and return the failure branch. `ModelResult` is a discriminated union,
   *  so the narrowing has to be a real check rather than an expect() the compiler cannot see. */
  async function failedCall(body: string, status: number) {
    reset(() => new Response(body, { status }));
    const r = await chat(cfg({ maxRetries: 0 }), { messages: [{ role: "user", content: "hi" }] });
    if (r.ok) throw new Error("expected the call to fail");
    return r;
  }

  test("a bare 404 names the likely cause (base URL missing its version path)", async () => {
    const r = await failedCall("", 404);
    expect(r.status).toBe(404);
    expect(r.error).toContain("MODEL_BASE_URL");
    expect(r.error).not.toBe("(empty error body)");
  });

  test("any other empty body still carries its status", async () => {
    expect((await failedCall("", 502)).error).toBe("HTTP 502 with an empty error body");
  });

  test("a NON-empty body is untouched by the status argument", async () => {
    const body = JSON.stringify({ error: { message: "over quota" } });
    expect((await failedCall(body, 429)).error).toBe("over quota");
  });
});
