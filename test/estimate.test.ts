// The pre-send size estimate decides when a run compacts and when it gives up as irreducible.
// A carried Gemini thought signature must not weigh on it: live (2026-12-10), a run at a 9,000
// token ceiling logged four `context_irreducible` errors with signatures counted as text and
// none without, for the same task.

import { expect, test } from "bun:test";
import type { ChatMsg } from "../src/provider";
import { estimateTokens } from "../src/run";

const step = (i: number, signature?: string): ChatMsg[] => [
  {
    role: "assistant",
    content: null,
    tool_calls: [
      { id: `call_${i}`, type: "function", function: { name: "read_file", arguments: "{}" } },
    ],
    ...(signature ? { reasoningDetails: [{ type: "reasoning.encrypted", data: signature }] } : {}),
  },
  { role: "tool", tool_call_id: `call_${i}`, content: "ok" },
];

test("a carried thought signature does not count toward the request size", () => {
  const plain = Array.from({ length: 30 }, (_, i) => step(i)).flat();
  const signed = Array.from({ length: 30 }, (_, i) => step(i, "A".repeat(1200))).flat();
  expect(estimateTokens(signed, [], 0)).toBe(estimateTokens(plain, [], 0));
});

test("everything else still counts: a longer tool result is a larger estimate", () => {
  const short: ChatMsg[] = [{ role: "tool", tool_call_id: "c", content: "ok" }];
  const long: ChatMsg[] = [{ role: "tool", tool_call_id: "c", content: "x".repeat(3000) }];
  expect(estimateTokens(long, [], 0)).toBeGreaterThan(estimateTokens(short, [], 0) + 1000);
});

test("only the carry field is left out: a tool schema that uses the same name still counts", () => {
  const signed = step(1, "A".repeat(600));
  const tool = (description: string) => [
    {
      type: "function" as const,
      function: {
        name: "explain",
        description: "x",
        parameters: {
          type: "object",
          properties: { reasoningDetails: { type: "string", description } },
        },
      },
    },
  ];
  expect(estimateTokens(signed, tool("y".repeat(9000)), 0)).toBeGreaterThan(
    estimateTokens(signed, tool("y"), 0) + 3000,
  );
});
