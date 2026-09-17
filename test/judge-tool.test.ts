// SPDX-License-Identifier: Apache-2.0
// The agent-callable `judge` tool (slice 2). The rails are the operator's, the design is the
// agent's, the executor is slice 1's. Load-bearing: a source is a handle of THIS run, fields are
// allowlisted twice (judge and return), missing evidence is unknown not no, the per-run dollar rail
// holds, and a lane without the rails has no tool at all.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtinTools } from "../src/builtins";
import { loadConfig } from "../src/config";
import { JudgeLane, type JudgeResult, parseJudgeFile, qid } from "../src/judge";
import { parseJudgeToolArgs, runJudgeTool } from "../src/judge-tool";
import { Queue } from "../src/queue";
import type { ToolDef } from "../src/tools";
import { makeDeps, textResult, toolCallResult } from "./helpers";

const FILE = {
  version: 1,
  tool: {
    enabled: true,
    fields: { search: ["headline", "location", "roles", "education"], "*": ["headline"] },
    budget: {
      max_cost_per_run_usd: 0.01,
      max_rows_per_call: 50,
      max_questions: 4,
      deadline_ms: 5_000,
    },
  },
};
const rails = () => {
  const f = parseJudgeFile(JSON.stringify(FILE));
  if (!f.tool) throw new Error("rails");
  return f.tool;
};

/** Answers every question from a per-row table keyed by headline. */
function fakeClient(table: Record<string, Record<string, number>>) {
  const calls: unknown[] = [];
  const client = async (
    state: unknown,
    questions: Record<string, unknown>,
  ): Promise<JudgeResult> => {
    calls.push(state);
    const rows = (state as { rows: Record<string, unknown>[] }).rows;
    const answers: Record<string, unknown> = {};
    for (const id of Object.keys(questions)) {
      const [qn, j] = id.split("__");
      const h = String((rows[Number(j)]?.roles as string[] | undefined)?.[0] ?? "");
      answers[id] = { type: "noul", noul: table[h]?.[qn ?? ""] ?? 0.5 };
    }
    return {
      ok: true,
      answers,
      inputTokens: 1_000,
      model: "jev-1.13.0",
      modelMatched: true,
      latencyMs: 1,
    };
  };
  return { client, calls };
}

const ROWS = [
  {
    headline: "SDR at Glean",
    location: "US",
    roles: ["SDR @ Glean (2026-03 to now)"],
    education: ["BA 2019"],
  },
  {
    headline: "BDR at Rippling",
    location: "US",
    roles: ["BDR @ Rippling (2025-12 to now)"],
    education: ["BS 2024"],
  },
  { headline: "Recruiter", location: "US", roles: ["Recruiter"], education: [] },
  {
    headline: "SDR unknown degree",
    location: "US",
    roles: ["SDR @ HubSpot (2025-10 to now)"],
    education: [],
  },
];
const TABLE = {
  "SDR @ Glean (2026-03 to now)": { is_sdr: 0.95, degree_2023_plus: 0.02 },
  "BDR @ Rippling (2025-12 to now)": { is_sdr: 0.92, degree_2023_plus: 0.9 },
  Recruiter: { is_sdr: 0.03, degree_2023_plus: 0.5 },
  "SDR @ HubSpot (2025-10 to now)": { is_sdr: 0.9, degree_2023_plus: 0.5 },
};
const QUESTIONS = {
  is_sdr: { instructions: "Does `row.roles` show a current SDR or BDR role?" },
  degree_2023_plus: {
    instructions: "Does `row.education` state a bachelor's degree dated 2023 or later?",
  },
};

function env(lane: JudgeLane, over: Partial<Parameters<typeof runJudgeTool>[1]> = {}) {
  const events: { call: unknown[]; decision: unknown[] } = { call: [], decision: [] };
  let spent = 0;
  return {
    events,
    spent: () => spent,
    env: {
      lane,
      rails: rails(),
      callResult: (id: string) =>
        id === "call_7"
          ? { tool: "search", result: JSON.stringify({ output: { data: ROWS } }) }
          : null,
      spentUsd: () => spent,
      charge: (usd: number) => {
        spent += usd;
      },
      emitCall: (a: unknown) => events.call.push(a),
      emitDecision: (a: unknown) => events.decision.push(a),
      ...over,
    },
  };
}

describe("judge.json tool rails", () => {
  test("parse with defaults; an enabled tool needs a fields list; bad numbers named", () => {
    const r = rails();
    expect(r.enabled).toBe(true);
    expect(r.budget.max_questions).toBe(4);
    expect(r.sources).toEqual({ call_id: true, inline: true });
    const d = parseJudgeFile('{"version":1,"tool":{"enabled":true,"fields":{"*":["a"]}}}').tool;
    expect(d?.budget).toEqual({
      max_cost_per_run_usd: 0.25,
      max_rows_per_call: 500,
      max_questions: 8,
      deadline_ms: 30_000,
    });
    expect(() => parseJudgeFile('{"version":1,"tool":{"enabled":true}}')).toThrow(
      "needs at least one fields list",
    );
    expect(() =>
      parseJudgeFile(
        '{"version":1,"tool":{"enabled":true,"fields":{"*":["a"]},"budget":{"max_questions":9}}}',
      ),
    ).toThrow("budget.max_questions");
    expect(() =>
      parseJudgeFile('{"version":1,"tool":{"enabled":true,"fields":{"*":["__proto__"]}}}'),
    ).toThrow("fields.*");
    expect(() =>
      parseJudgeFile('{"version":1,"tool":{"enabled":true,"fields":{"*":["a"]},"extra":1}}'),
    ).toThrow('unknown key "extra"');
    // policies stay optional beside a tool
    expect(
      parseJudgeFile('{"version":1,"tool":{"enabled":false,"fields":{"*":["a"]}}}').policies,
    ).toEqual([]);
  });
});

describe("parseJudgeToolArgs", () => {
  const base = {
    source: { call_id: "call_7" },
    tool: "search",
    ask: "US SDRs with a 2023+ bachelor's",
    judge_fields: ["roles", "education"],
    questions: QUESTIONS,
  };
  test("valid args parse with defaults", () => {
    const a = parseJudgeToolArgs(base, rails());
    expect(a.threshold).toBe(0.5);
    expect(a.return).toBe("matches");
    expect(a.combine).toBeUndefined();
  });
  test("every rail is enforced with a message the agent can act on", () => {
    const r = rails();
    expect(() => parseJudgeToolArgs({ ...base, source: {} }, r)).toThrow(
      "exactly one of call_id or rows",
    );
    expect(() => parseJudgeToolArgs({ ...base, source: { call_id: "c", rows: [] } }, r)).toThrow(
      "exactly one",
    );
    expect(() => parseJudgeToolArgs({ ...base, judge_fields: ["email"] }, r)).toThrow(
      "not allowed by the operator: email",
    );
    expect(() => parseJudgeToolArgs({ ...base, return_fields: ["roles", "phone"] }, r)).toThrow(
      "not allowed by the operator: phone",
    );
    expect(() =>
      parseJudgeToolArgs({ ...base, tool: "other", judge_fields: ["roles"] }, r),
    ).toThrow("not allowed by the operator: roles"); // "*" allows only headline
    expect(() =>
      parseJudgeToolArgs(
        {
          ...base,
          questions: {
            a: { instructions: "x" },
            b: { instructions: "x" },
            c: { instructions: "x" },
            d: { instructions: "x" },
            e: { instructions: "x" },
          },
        },
        r,
      ),
    ).toThrow("at most 4 questions");
    expect(() => parseJudgeToolArgs({ ...base, combine: { all: ["nope"] } }, r)).toThrow(
      "known question ids",
    );
    expect(() =>
      parseJudgeToolArgs({ ...base, combine: { all: ["is_sdr"], any: ["is_sdr"] } }, r),
    ).toThrow("combine must be");
    expect(() => parseJudgeToolArgs({ ...base, threshold: 1 }, r)).toThrow("threshold");
    expect(() => parseJudgeToolArgs({ ...base, return: "prose" }, r)).toThrow("return must be");
    expect(() =>
      parseJudgeToolArgs({ ...base, source: { rows: Array.from({ length: 201 }, () => ({})) } }, r),
    ).toThrow("at most 200 rows");
    const noInline = parseJudgeFile(
      JSON.stringify({ ...FILE, tool: { ...FILE.tool, sources: { inline: false } } }),
    ).tool;
    if (!noInline) throw new Error("rails");
    expect(() => parseJudgeToolArgs({ ...base, source: { rows: [{}] } }, noInline)).toThrow(
      "not enabled by the operator",
    );
  });
});

describe("runJudgeTool", () => {
  const lane = () =>
    new JudgeLane({
      policies: [],
      client: fakeClient(TABLE).client,
      pricePerMtok: 1,
      model: "jev-1.13.0",
    });

  test("call_id source: matches, rejected, unknown (missing gating field), counts and scores; numbers only", async () => {
    const { env: e, events, spent } = env(lane());
    const out = JSON.parse(
      await runJudgeTool(
        {
          source: { call_id: "call_7" },
          tool: "search",
          ask: "US SDRs with a 2023+ bachelor's",
          judge_fields: ["roles", "education"],
          return_fields: ["headline"],
          questions: QUESTIONS,
          combine: { all: ["is_sdr", "degree_2023_plus"] },
        },
        e,
      ),
    );
    expect(out.rows_in).toBe(4);
    expect(out.matched).toBe(1); // BDR at Rippling
    expect(out.rejected).toBe(2); // Glean (old degree), Recruiter
    expect(out.unknown).toBe(1); // SDR with no education on the row: unknown, never a no
    expect(out.unknown_rows).toEqual([{ i: 3, missing: ["education"] }]);
    expect(out.matches).toHaveLength(1);
    expect(out.matches[0].data).toEqual({ headline: "BDR at Rippling" });
    expect(out.matches[0].ref).toEqual({ call_id: "call_7", index: 1 });
    expect(out.matches[0].scores).toEqual({ is_sdr: 0.92, degree_2023_plus: 0.9 });
    expect(JSON.stringify(out)).not.toContain("roles"); // return_fields only
    expect(spent()).toBeCloseTo(0.001, 6); // 1,000 tokens at the test price, once
    expect(events.decision).toHaveLength(1);
    expect((events.decision[0] as { origin: string }).origin).toBe("tool");
    expect((events.call[0] as { origin: string }).origin).toBe("tool");
  });

  test("any-combine, scores and counts modes, inline rows", async () => {
    const { env: e } = env(lane());
    const anyOut = JSON.parse(
      await runJudgeTool(
        {
          source: { rows: ROWS },
          tool: "search",
          ask: "x",
          judge_fields: ["roles", "education"],
          questions: QUESTIONS,
          combine: { any: ["is_sdr", "degree_2023_plus"] },
          return: "counts",
        },
        e,
      ),
    );
    expect(anyOut.matched).toBe(3);
    expect(anyOut.matches).toBeUndefined();
    const scores = JSON.parse(
      await runJudgeTool(
        {
          source: { rows: ROWS },
          tool: "search",
          ask: "x",
          judge_fields: ["roles", "education"],
          questions: QUESTIONS,
          return: "scores",
        },
        e,
      ),
    );
    expect(scores.scores).toHaveLength(4);
    expect(scores.scores[0].ref).toEqual({ inline: 0 });
    expect(scores.matches).toBeUndefined();
  });

  test("the per-run dollar rail stops the tool; a bad call id, a mismatched tool, a non-JSON result are named", async () => {
    const { env: e } = env(lane());
    const args = {
      source: { call_id: "call_7" },
      tool: "search",
      ask: "x",
      judge_fields: ["headline"],
      questions: QUESTIONS,
    };
    for (let i = 0; i < 10; i++) await runJudgeTool(args, e); // $0.001 each against a $0.01 rail
    expect(await runJudgeTool(args, e)).toContain("judge budget");
    const { env: e2 } = env(lane());
    expect(await runJudgeTool({ ...args, source: { call_id: "nope" } }, e2)).toContain(
      'no tool call "nope"',
    );
    expect(await runJudgeTool({ ...args, tool: "web_search" }, e2)).toContain(
      "was search, not web_search",
    );
    const { env: e3 } = env(lane(), {
      callResult: () => ({ tool: "search", result: "plain text" }),
    });
    expect(await runJudgeTool(args, e3)).toContain("is not JSON");
  });

  test("an abstaining judge (endpoint down) reports abstained rows and no matches, never throws", async () => {
    const down = new JudgeLane({
      policies: [],
      client: async () => ({ ok: false, error: "boom", class: "transient", latencyMs: 1 }),
      pricePerMtok: 1,
      model: "m",
    });
    const { env: e } = env(down);
    const out = JSON.parse(
      await runJudgeTool(
        {
          source: { rows: ROWS },
          tool: "search",
          ask: "x",
          judge_fields: ["roles", "education"],
          questions: QUESTIONS,
        },
        e,
      ),
    );
    expect(out.abstained).toBe(4);
    expect(out.matched).toBe(0);
  });
});

describe("registration and the run loop", () => {
  test("no rails → no judge tool; rails without the key → config has no judgeTool; both → the tool exists", () => {
    const base = {
      workspace: "/tmp/ws",
      exaKey: "x",
      codeCli: ["codex"],
      selfCmd: ["delta"],
      subagentDepth: 0,
    };
    expect(builtinTools(base).has("judge")).toBe(false);
    expect(builtinTools({ ...base, judgeTool: true }).has("judge")).toBe(true);
    const ws = mkdtempSync(join(tmpdir(), "delta-judge-tool-"));
    writeFileSync(join(ws, "judge.json"), JSON.stringify(FILE));
    expect(loadConfig({ DELTA_WORKSPACE: ws, DELTA_JUDGE_KEY: "k" }).judgeTool).toBeUndefined(); // no egress
    const on = loadConfig({ DELTA_WORKSPACE: ws, DELTA_JUDGE_KEY: "k", DELTA_JUDGE_EGRESS: "1" });
    expect(on.judgeTool?.enabled).toBe(true);
    expect(on.judgePolicies).toEqual([]);
  });

  test("end to end: the agent fetches, then judges the fetch by call id; the result reaches the model and the cost the run", async () => {
    const ws = mkdtempSync(join(tmpdir(), "delta-judge-tool-run-"));
    const search: ToolDef = {
      name: "search",
      description: "s",
      parameters: { type: "object", properties: {} },
      idempotent: true,
      execute: async () => JSON.stringify({ output: { data: ROWS } }),
    };
    const { client } = fakeClient(TABLE);
    const lane = new JudgeLane({ policies: [], client, pricePerMtok: 1, model: "jev-1.13.0" });
    let turn = 0;
    let judgeResult = "";
    const chat = async (req: { messages: { role: string; content?: string }[] }) => {
      turn++;
      if (turn === 1) return toolCallResult("search", {}, "call_s1");
      if (turn === 2)
        return toolCallResult(
          "judge",
          {
            source: { call_id: "call_s1" },
            tool: "search",
            ask: "US SDRs with a 2023+ bachelor's",
            judge_fields: ["roles", "education"],
            return_fields: ["headline"],
            questions: QUESTIONS,
            combine: { all: ["is_sdr", "degree_2023_plus"] },
          },
          "call_j1",
        );
      judgeResult = String(req.messages.filter((m) => m.role === "tool").at(-1)?.content ?? "");
      return textResult("done");
    };
    const tools = builtinTools({
      workspace: ws,
      exaKey: "x",
      codeCli: ["codex"],
      selfCmd: ["delta"],
      subagentDepth: 0,
      judgeTool: true,
    });
    tools.set("search", search);
    const deps = makeDeps(chat as never, tools, { workspace: ws, judge: lane, judgeTool: rails() });
    const queue = new Queue(deps);
    const done = await queue.wait(queue.enqueue({ input: "find SDRs" }).id);
    expect(done.status).toBe("done");
    const out = JSON.parse(judgeResult);
    expect(out.matched).toBe(1);
    expect(out.matches[0].data.headline).toBe("BDR at Rippling");
    expect(JSON.parse(done.usage ?? "{}").costUsd).toBeGreaterThanOrEqual(0.001);
    const ev = (
      deps.db
        .query("SELECT type, data FROM events WHERE run_id = ? AND type = 'judge.decision'")
        .all(done.id) as { data: string }[]
    ).map((r) => JSON.parse(r.data));
    expect(ev).toHaveLength(1);
    expect(ev[0].origin).toBe("tool");
    expect(ev[0].call_id).toBe("call_s1");
  });
});
