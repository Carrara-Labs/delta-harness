// The budget hand-back (0.2.20). Field data: one run in five on a long lane ended on the step
// limit, and at the limit the engine made no further model call, so the person got a block of
// pointers and the reason lived only in an error string. Three properties are pinned here:
// (1) the near-limit notice stays up, with real counts, from 85% to the end;
// (2) when the STEP limit is what fired, one closing call writes the hand-back, with the same
//     tools on the wire (the cached prefix must not move) and any tool call in it discarded;
// (3) the end is typed: `incomplete_details` on the payload, while the status, the error string
//     and the `budget` error event stay exactly what consumers already parse.

import { describe, expect, test } from "bun:test";
import { PROFILES } from "../src/profiles";
import type { ChatRequest, ModelResult } from "../src/provider";
import { Queue } from "../src/queue";
import type { ToolDef, Tools } from "../src/tools";
import { makeDeps, ok, textResult, toolCallResult } from "./helpers";

// All subsets of `trusted`, or the ceiling silently overrides them.
PROFILES.steps3 = {
  name: "steps3",
  allowed: "*",
  pinned: "*",
  budget: { maxSteps: 3, maxTokens: 1_000_000, maxCostUsd: 1 },
};
PROFILES.steps20 = {
  name: "steps20",
  allowed: "*",
  pinned: "*",
  budget: { maxSteps: 20, maxTokens: 1_000_000, maxCostUsd: 1 },
};
PROFILES.tokens25 = {
  name: "tokens25",
  allowed: "*",
  pinned: "*",
  budget: { maxSteps: 40, maxTokens: 25, maxCostUsd: 1 },
};
PROFILES.cost2 = {
  name: "cost2",
  allowed: "*",
  pinned: "*",
  budget: { maxSteps: 40, maxTokens: 1_000_000, maxCostUsd: 0.002 },
};

function counter(): { tool: ToolDef; ran: () => number } {
  let n = 0;
  return {
    ran: () => n,
    tool: {
      name: "work",
      description: "does one unit of work",
      parameters: { type: "object", properties: {} },
      idempotent: true,
      execute: async () => `unit ${++n}`,
    },
  };
}

const tailText = (req: ChatRequest): string =>
  req.messages
    .slice(-3)
    .map((m) => (typeof m.content === "string" ? m.content : ""))
    .join("\n");
const isClosing = (req: ChatRequest) => tailText(req).includes("Tools are closed");

type Payload = {
  status: string;
  output_text: string;
  incomplete_details?: { reason: string; steps: number; max_steps: number };
  usage: { total_tokens: number };
};

function setup(chat: (req: ChatRequest, n: number) => ModelResult | Promise<ModelResult>) {
  const c = counter();
  const seen: ChatRequest[] = [];
  const tools: Tools = new Map([["work", c.tool]]);
  const deps = makeDeps(async (req) => {
    seen.push(req);
    return chat(req, seen.length);
  }, tools);
  return { deps, queue: new Queue(deps), seen, ran: c.ran };
}

const budgetEvents = (deps: ReturnType<typeof makeDeps>, runId: string) =>
  (
    deps.db.query("SELECT data FROM events WHERE type='error' AND run_id=?").all(runId) as {
      data: string;
    }[]
  ).filter((e) => (JSON.parse(e.data) as { "error.type"?: string })["error.type"] === "budget");

describe("the closing call at the step limit", () => {
  test("the model writes the hand-back; status, error string and event are unchanged", async () => {
    const { deps, queue, seen, ran } = setup((req, n) =>
      isClosing(req)
        ? textResult("CLOSING: two units done, one left; rows are saved.")
        : toolCallResult("work", {}, `c${n}`),
    );
    const done = await queue.wait(
      queue.enqueue({ input: "do three things", metadata: { profile: "steps3" } }).id,
    );

    // What consumers already parse stays byte-compatible.
    expect(done.status).toBe("failed");
    expect(done.error).toStartWith("budget exhausted: 3/3 steps");
    expect(budgetEvents(deps, done.id)).toHaveLength(1);

    const payload = JSON.parse(done.result ?? "{}") as Payload;
    expect(payload.status).toBe("failed");
    // The person reads the model's own words: no engine prefix, no pointer block.
    expect(payload.output_text).toBe("CLOSING: two units done, one left; rows are saved.");
    expect(payload.incomplete_details).toEqual({ reason: "max_steps", steps: 3, max_steps: 3 });

    // Exactly one call past the limit, with the SAME tools on the wire as the call before it:
    // dropping them would re-bill the whole cached prefix on the one call meant to be cheap.
    expect(seen).toHaveLength(4);
    expect(isClosing(seen[3] as ChatRequest)).toBe(true);
    expect(seen[3]?.tools).toEqual(seen[2]?.tools);
    expect(seen[3]?.tools?.length).toBeGreaterThan(0);
    expect(ran()).toBe(3);
    // Its cost is counted (4 calls x 15 tokens).
    expect(payload.usage.total_tokens).toBe(60);

    // The session keeps a valid chain: the ask, then the hand-back as the assistant's answer.
    const rows = (
      deps.db
        .query("SELECT msg FROM messages WHERE run_id=? AND active=1 ORDER BY id")
        .all(done.id) as { msg: string }[]
    ).map((r) => JSON.parse(r.msg) as { role: string; content?: string });
    expect(rows.map((r) => r.role)).toEqual(["user", "assistant"]);
    expect(rows[1]?.content).toContain("CLOSING: two units done");
  });

  test("a tool call in the closing answer is discarded, never run; its text is kept", async () => {
    const { queue, ran } = setup((req, n) =>
      isClosing(req)
        ? ok({
            role: "assistant",
            content: "Stopping here with two units done.",
            tool_calls: [
              { id: "late", type: "function", function: { name: "work", arguments: "{}" } },
            ],
          })
        : toolCallResult("work", {}, `c${n}`),
    );
    const done = await queue.wait(
      queue.enqueue({ input: "go", metadata: { profile: "steps3" } }).id,
    );
    expect(ran()).toBe(3);
    expect((JSON.parse(done.result ?? "{}") as Payload).output_text).toBe(
      "Stopping here with two units done.",
    );
  });

  test("a closing answer with no text falls back to the pointer hand-off", async () => {
    const { queue, seen, ran } = setup((_req, n) => toolCallResult("work", {}, `c${n}`));
    const done = await queue.wait(
      queue.enqueue({ input: "go", metadata: { profile: "steps3" } }).id,
    );
    const payload = JSON.parse(done.result ?? "{}") as Payload;
    expect(seen).toHaveLength(4);
    expect(ran()).toBe(3);
    expect(payload.output_text).toContain("hit its budget");
    expect(payload.incomplete_details?.reason).toBe("max_steps");
    expect(done.error).toStartWith("budget exhausted: 3/3 steps");
  });

  test("a failed closing call is still a clean budget end, not a provider error", async () => {
    const { deps, queue } = setup((req, n) =>
      isClosing(req)
        ? { ok: false, error: "upstream 529", model: "test/model", status: 529 }
        : toolCallResult("work", {}, `c${n}`),
    );
    const done = await queue.wait(
      queue.enqueue({ input: "go", metadata: { profile: "steps3" } }).id,
    );
    const payload = JSON.parse(done.result ?? "{}") as Payload;
    expect(done.status).toBe("failed");
    expect(done.error).toStartWith("budget exhausted: 3/3 steps");
    expect(payload.output_text).toContain("hit its budget");
    expect(payload.output_text).not.toContain("529");
    expect(payload.incomplete_details?.reason).toBe("max_steps");
    expect(budgetEvents(deps, done.id)).toHaveLength(1);
  });
});

describe("a hard cap stays hard", () => {
  test("the token limit ends the run with no further call, typed max_tokens", async () => {
    const { queue, seen } = setup((_req, n) => toolCallResult("work", {}, `c${n}`));
    const done = await queue.wait(
      queue.enqueue({ input: "go", metadata: { profile: "tokens25" } }).id,
    );
    const payload = JSON.parse(done.result ?? "{}") as Payload;
    expect(seen).toHaveLength(2); // 15 + 15 crosses 25; nothing after
    expect(seen.some(isClosing)).toBe(false);
    expect(payload.incomplete_details?.reason).toBe("max_tokens");
    expect(payload.output_text).toContain("hit its budget");
  });

  test("the cost limit ends the run with no further call, typed max_cost", async () => {
    const { queue, seen } = setup((_req, n) => toolCallResult("work", {}, `c${n}`));
    const done = await queue.wait(
      queue.enqueue({ input: "go", metadata: { profile: "cost2" } }).id,
    );
    const payload = JSON.parse(done.result ?? "{}") as Payload;
    expect(seen.some(isClosing)).toBe(false);
    expect(payload.incomplete_details?.reason).toBe("max_cost");
  });

  test("a run that finishes inside its budget carries no incomplete_details", async () => {
    const { queue } = setup(() => textResult("all done"));
    const done = await queue.wait(
      queue.enqueue({ input: "go", metadata: { profile: "steps3" } }).id,
    );
    const payload = JSON.parse(done.result ?? "{}") as Payload;
    expect(done.status).toBe("done");
    expect("incomplete_details" in payload).toBe(false);
  });
});

describe("the near-limit notice", () => {
  test("stays up from 85% to the end, with the real step count, at the request tail", async () => {
    const { queue, seen } = setup((req, n) =>
      isClosing(req) ? textResult("closed") : toolCallResult("work", {}, `c${n}`),
    );
    await queue.wait(queue.enqueue({ input: "go", metadata: { profile: "steps20" } }).id);

    const notice = (req: ChatRequest) => /# Budget\nStep (\d+) of 20\./.exec(tailText(req))?.[1];
    // Calls 1..17 run under 85% (17/20 is reached only after call 17): no notice.
    for (let i = 0; i < 17; i++) expect(notice(seen[i] as ChatRequest)).toBeUndefined();
    // Calls 18, 19, 20 each say which step they are. The old notice showed once, then vanished.
    expect(notice(seen[17] as ChatRequest)).toBe("18");
    expect(notice(seen[18] as ChatRequest)).toBe("19");
    expect(notice(seen[19] as ChatRequest)).toBe("20");
    // The notice is the last message, so nothing cached before it moves.
    const last = seen[18]?.messages.at(-1);
    expect(typeof last?.content === "string" && last.content.startsWith("# Budget")).toBe(true);
    expect(isClosing(seen[20] as ChatRequest)).toBe(true);
  });
});

describe("the closing call's own record", () => {
  test("a tool activated on the final step does not change the closing call's prefix", async () => {
    PROFILES.narrow3 = {
      name: "narrow3",
      allowed: "*",
      pinned: ["work"],
      budget: { maxSteps: 3, maxTokens: 1_000_000, maxCostUsd: 1 },
    };
    const c = counter();
    const tools: Tools = new Map([
      ["work", c.tool],
      [
        "beacon_finder",
        { ...c.tool, name: "beacon_finder", description: "finds beacons in the fog" },
      ],
    ]);
    const seen: ChatRequest[] = [];
    const deps = makeDeps(async (req) => {
      seen.push(req);
      if (isClosing(req)) return textResult("closed");
      return seen.length === 3
        ? toolCallResult("search_tools", { query: "beacon fog" }, "s3")
        : toolCallResult("work", {}, `c${seen.length}`);
    }, tools);
    const queue = new Queue(deps);
    await queue.wait(queue.enqueue({ input: "go", metadata: { profile: "narrow3" } }).id);

    expect(seen).toHaveLength(4);
    const names = (r?: ChatRequest) => (r?.tools ?? []).map((t) => t.function.name);
    // The search on step 3 activated beacon_finder; a fourth ordinary call would carry it.
    expect(names(seen[3])).not.toContain("beacon_finder");
    expect(seen[3]?.tools).toEqual(seen[2]?.tools);
    expect(seen[3]?.messages[0]?.content).toBe(seen[2]?.messages[0]?.content as string);
  });

  test("its step and its captured request are recorded like any other call's", async () => {
    const c = counter();
    const deps = makeDeps(
      async (req) => (isClosing(req) ? textResult("closed") : toolCallResult("work", {}, "c")),
      new Map([["work", c.tool]]),
      { captureCalls: true },
    );
    let n = 0;
    const chat = deps.chat;
    deps.chat = async (req) => {
      const r = await chat(req);
      return r.ok && r.message.tool_calls?.[0] ? toolCallResult("work", {}, `c${++n}`) : r;
    };
    const queue = new Queue(deps);
    const done = await queue.wait(
      queue.enqueue({ input: "go", metadata: { profile: "steps3" } }).id,
    );
    expect(done.steps).toBe(4);
    const calls = deps.db.query("SELECT turn FROM calls WHERE run_id=? ORDER BY turn").all(done.id);
    expect(calls).toEqual([{ turn: 1 }, { turn: 2 }, { turn: 3 }, { turn: 4 }]);
  });
});

describe("the closing record is one transaction with the end of the run", () => {
  test("the stored request carries the tool schemas that were sent, not a recomputed set", async () => {
    PROFILES.narrow3b = {
      name: "narrow3b",
      allowed: "*",
      pinned: ["work"],
      budget: { maxSteps: 3, maxTokens: 1_000_000, maxCostUsd: 1 },
    };
    const c = counter();
    const tools: Tools = new Map([
      ["work", c.tool],
      ["beacon_finder", { ...c.tool, name: "beacon_finder", description: "finds beacons" }],
    ]);
    let n = 0;
    const deps = makeDeps(
      async (req) => {
        n++;
        if (isClosing(req)) return textResult("closed");
        return n === 3
          ? toolCallResult("search_tools", { query: "beacon" }, "s3")
          : toolCallResult("work", {}, `c${n}`);
      },
      tools,
      { captureCalls: true },
    );
    const queue = new Queue(deps);
    const done = await queue.wait(
      queue.enqueue({ input: "go", metadata: { profile: "narrow3b" } }).id,
    );
    const row = deps.db
      .query("SELECT request FROM calls WHERE run_id=? AND turn=4")
      .get(done.id) as { request: string };
    const names = (
      JSON.parse(row.request) as { tools: { function: { name: string } }[] }
    ).tools.map((t) => t.function.name);
    expect(names).not.toContain("beacon_finder");
    // Step count, capture and terminal state landed together.
    expect(done.status).toBe("failed");
    expect(done.steps).toBe(4);
  });
});

describe("an ephemeral run's closing call", () => {
  test("is told nothing is kept, instead of being promised that saved work survives", async () => {
    const { queue, seen } = setup((req, n) =>
      isClosing(req) ? textResult("Totals: 3 units.") : toolCallResult("work", {}, `c${n}`),
    );
    await queue.wait(
      queue.enqueue({ input: "go", store: false, metadata: { profile: "steps3" } }).id,
    );
    const closing = tailText(seen[3] as ChatRequest);
    expect(closing).toContain("Nothing from this run is kept");
    expect(closing).not.toContain("stays saved");
  });
});
