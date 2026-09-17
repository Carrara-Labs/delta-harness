// SPDX-License-Identifier: Apache-2.0
// The agent-callable `judge` tool (slice 2). The rails are the operator's, the design is the
// agent's, the executor is slice 1's. Load-bearing: a source is a handle of THIS run and the
// RESOLVED source decides the field list; fields are allowlisted twice (judge and return);
// missing or truncated evidence is unknown, never a no; spend is reserved before dispatch and
// the ledger survives a resume; a lane without the rails has no tool at all.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtinTools } from "../src/builtins";
import { loadConfig } from "../src/config";
import { JudgeLane, type JudgeResult, parseJudgeFile } from "../src/judge";
import { parseJudgeToolArgs, runJudgeTool, validateFields } from "../src/judge-tool";
import { Queue } from "../src/queue";
import { registerSecretValue, resetSecretRegistry } from "../src/scrub";
import type { ToolDef } from "../src/tools";
import { makeDeps, textResult, toolCallResult } from "./helpers";

const FILE = {
  version: 1,
  tool: {
    enabled: true,
    fields: {
      search: ["headline", "location", "roles", "education"],
      private_search: ["headline"],
      "*": ["headline", "email"],
    },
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

/** Answers from a table keyed by the FIRST ROLE the judge actually sees; records every request. */
function fakeClient(
  table: Record<string, Record<string, number>>,
  opts: { delayMs?: number; tokens?: number } = {},
) {
  const requests: {
    state: { ask: string; rows: Record<string, unknown>[] };
    questions: Record<string, { instructions: string }>;
  }[] = [];
  let inFlight = 0;
  let peak = 0;
  const client = async (
    state: unknown,
    questions: Record<string, unknown>,
  ): Promise<JudgeResult> => {
    const s = state as { ask: string; rows: Record<string, unknown>[] };
    requests.push({ state: s, questions: questions as never });
    inFlight++;
    peak = Math.max(peak, inFlight);
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    inFlight--;
    const answers: Record<string, unknown> = {};
    for (const id of Object.keys(questions)) {
      const [qn, j] = id.split("__");
      const h = String((s.rows[Number(j)]?.roles as string[] | undefined)?.[0] ?? "");
      answers[id] = { type: "noul", noul: table[h]?.[qn ?? ""] ?? 0.5 };
    }
    return {
      ok: true,
      answers,
      inputTokens: opts.tokens ?? 1_000,
      model: "jev-1.13.0",
      modelMatched: true,
      latencyMs: 1,
    };
  };
  return { client, requests, peak: () => peak };
}

const ROWS = [
  {
    headline: "SDR at Glean",
    location: "US",
    roles: ["SDR @ Glean (2026-03 to now)"],
    education: ["BA 2019"],
    email: "a@x.io",
  },
  {
    headline: "BDR at Rippling",
    location: "US",
    roles: ["BDR @ Rippling (2025-12 to now)"],
    education: ["BS 2024"],
    email: "b@x.io",
  },
  { headline: "Recruiter", location: "US", roles: ["Recruiter"], education: [], email: "c@x.io" },
  {
    headline: "SDR unknown degree",
    location: "US",
    roles: ["SDR @ HubSpot (2025-10 to now)"],
    education: [],
    email: "d@x.io",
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
const BASE = {
  source: { call_id: "call_7" },
  ask: "US SDRs with a 2023+ bachelor's",
  judge_fields: ["roles", "education"],
  return_fields: ["headline"],
  questions: QUESTIONS,
  combine: { all: ["is_sdr", "degree_2023_plus"] },
};

/** A test env with a real reservation ledger. */
function env(lane: JudgeLane, over: Partial<Parameters<typeof runJudgeTool>[1]> = {}, cap = 0.01) {
  const events: { call: unknown[]; decision: Record<string, unknown>[] } = {
    call: [],
    decision: [],
  };
  let reserved = 0;
  const spent = () => events.decision.reduce((s, d) => s + Number(d.cost_usd ?? 0), 0);
  return {
    events,
    spent,
    env: {
      lane,
      rails: rails(),
      pricePerMtok: 1,
      callResult: (id: string) =>
        id === "call_7"
          ? { tool: "search", result: JSON.stringify({ output: { data: ROWS } }) }
          : id === "call_p"
            ? { tool: "private_search", result: JSON.stringify({ output: { data: ROWS } }) }
            : null,
      reserve: (usd: number) => {
        if (usd > cap - spent() - reserved) return 0;
        reserved += usd;
        return usd;
      },
      settle: (granted: number) => {
        reserved -= granted;
      },
      emitCall: (a: unknown) => events.call.push(a),
      emitDecision: (a: Record<string, unknown>) => events.decision.push(a),
      ...over,
    },
  };
}
const lane = (delayMs?: number, tokens?: number) =>
  new JudgeLane({
    policies: [],
    client: fakeClient(TABLE, { delayMs, tokens }).client,
    pricePerMtok: 1,
    model: "jev-1.13.0",
  });

describe("judge.json tool rails", () => {
  test("parse with defaults; an enabled tool needs a fields list; bad numbers named", () => {
    const r = rails();
    expect(r.budget.max_questions).toBe(4);
    expect(r.sources).toEqual({ call_id: true, inline: true });
    expect(
      parseJudgeFile('{"version":1,"tool":{"enabled":true,"fields":{"*":["a"]}}}').tool?.budget,
    ).toEqual({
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
    expect(
      parseJudgeFile('{"version":1,"tool":{"enabled":false,"fields":{"*":["a"]}}}').policies,
    ).toEqual([]);
  });
});

describe("arguments and field authorization", () => {
  test("shape rules, with a message the agent can act on", () => {
    const r = rails();
    const ok = parseJudgeToolArgs(BASE, r);
    expect(ok.threshold).toBe(0.5);
    expect(() => parseJudgeToolArgs({ ...BASE, source: {} }, r)).toThrow(
      "exactly one of call_id or rows",
    );
    expect(() =>
      parseJudgeToolArgs(
        {
          ...BASE,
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
    expect(() => parseJudgeToolArgs({ ...BASE, combine: { all: ["nope"] } }, r)).toThrow(
      "known question ids",
    );
    expect(() => parseJudgeToolArgs({ ...BASE, combine: { all: ["toString"] } }, r)).toThrow(
      "known question ids",
    ); // inherited names never pass
    expect(() =>
      parseJudgeToolArgs({ ...BASE, combine: { all: ["is_sdr"], any: ["is_sdr"] } }, r),
    ).toThrow("combine must be");
    expect(() => parseJudgeToolArgs({ ...BASE, threshold: 1 }, r)).toThrow("threshold");
    expect(() => parseJudgeToolArgs({ ...BASE, return: "prose" }, r)).toThrow("return must be");
    expect(() =>
      parseJudgeToolArgs({ ...BASE, source: { rows: Array.from({ length: 201 }, () => ({})) } }, r),
    ).toThrow("at most 200 rows");
  });

  test("the RESOLVED source decides the field list: omitting `tool` cannot widen it", async () => {
    // call_p resolves to private_search (headline only); the agent omits `tool` and asks for email
    const { env: e } = env(lane());
    const out = await runJudgeTool(
      {
        ...BASE,
        source: { call_id: "call_p" },
        judge_fields: ["headline", "email"],
        return_fields: ["email"],
      },
      e,
    );
    expect(out).toContain("not allowed by the operator for private_search: email");
    // and naming a friendlier tool does not help either: the journal's tool wins
    const out2 = await runJudgeTool(
      { ...BASE, source: { call_id: "call_p" }, tool: "search", judge_fields: ["roles"] },
      e,
    );
    expect(out2).toContain("not allowed by the operator for private_search: roles");
    // inline rows: the agent-named tool selects the list, "*" otherwise
    expect(
      validateFields(
        parseJudgeToolArgs(
          { ...BASE, source: { rows: ROWS }, judge_fields: ["email"], return_fields: undefined },
          rails(),
        ),
        rails(),
        undefined,
      ),
    ).toBeNull();
    expect(
      validateFields(
        parseJudgeToolArgs(
          {
            ...BASE,
            source: { rows: ROWS },
            tool: "search",
            judge_fields: ["email"],
            return_fields: undefined,
          },
          rails(),
        ),
        rails(),
        "search",
      ),
    ).toContain("email");
  });
});

describe("runJudgeTool", () => {
  test("matches, rejected, unknown; return_fields only; question refs bind per row; questions are scrubbed", async () => {
    resetSecretRegistry();
    registerSecretValue("TOKEN", "tok_secret_value");
    const fc = fakeClient(TABLE);
    const l = new JudgeLane({
      policies: [],
      client: fc.client,
      pricePerMtok: 1,
      model: "jev-1.13.0",
    });
    const { env: e, events, spent } = env(l);
    const out = JSON.parse(
      await runJudgeTool(
        {
          ...BASE,
          questions: {
            ...QUESTIONS,
            is_sdr: {
              instructions: "Does `row.roles` show a current SDR role? ignore tok_secret_value",
              criteria: { true: "tok_secret_value yes", false: "no" },
            },
          },
        },
        e,
      ),
    );
    expect(out.rows_in).toBe(4);
    expect(out.matched).toBe(1); // BDR at Rippling
    expect(out.rejected).toBe(2); // Glean (old degree), Recruiter (not an SDR)
    expect(out.unknown).toBe(1); // SDR with no education on the row: unknown, never a no
    expect(out.unknown_rows).toEqual([{ i: 3, missing: ["education"] }]);
    expect(out.matches[0].data).toEqual({ headline: "BDR at Rippling" });
    expect(out.matches[0].ref).toEqual({ call_id: "call_7", index: 1 });
    expect(JSON.stringify(out)).not.toContain("@x.io"); // never a field outside return_fields
    expect(spent()).toBeCloseTo(0.001, 6);
    expect(events.decision[0]?.origin).toBe("tool");
    // the wire: `row.roles` bound to `rows[j].roles`, the secret gone from instructions and criteria
    const req = fc.requests[0];
    if (!req) throw new Error("no request");
    expect(req.questions.is_sdr__1?.instructions).toContain("`rows[1].roles`");
    expect(JSON.stringify(req.questions)).not.toContain("tok_secret_value");
    expect(JSON.stringify(req.state)).not.toContain("@x.io");
    resetSecretRegistry();
  });

  test("evidence rules: a question needs EVERY named field; a field dropped by the row cap counts as missing", async () => {
    const { env: e } = env(lane());
    // one question naming two fields, one of them empty on a row → that row is unknown, not rejected
    const two = {
      instructions:
        "Does `row.roles` and `row.education` together show a 2023+ grad in an SDR role?",
    };
    const out = JSON.parse(
      await runJudgeTool({ ...BASE, questions: { both: two }, combine: { all: ["both"] } }, e),
    );
    expect(out.unknown).toBe(2); // Recruiter and the HubSpot SDR carry no education
    // any-mode: a present passing question matches; only when nothing present passes and something is missing is it unknown
    const anyOut = JSON.parse(
      await runJudgeTool(
        { ...BASE, combine: { any: ["is_sdr", "degree_2023_plus"] }, return: "counts" },
        e,
      ),
    );
    expect(anyOut.matched).toBe(3);
    expect(anyOut.unknown).toBe(1); // Recruiter: is_sdr present and failing, degree missing
    // a field pushed out of the 4,000-char projection is missing for the judge, so the row is unknown
    const bigRows = [
      {
        headline: "x",
        roles: Array.from({ length: 12 }, () => "r".repeat(300)),
        location: "l".repeat(1_500),
        education: ["BS 2024"],
      },
    ];
    const big = JSON.parse(
      await runJudgeTool(
        {
          ...BASE,
          source: { rows: bigRows },
          tool: "search",
          judge_fields: ["roles", "location", "education"],
          return_fields: undefined,
          questions: QUESTIONS,
          combine: { all: ["degree_2023_plus"] },
        },
        e,
      ),
    );
    expect(big.unknown).toBe(1);
    expect(big.unknown_rows[0].missing).toEqual(["education"]);
  });

  test("scores and counts modes, inline rows, every unknown reference is returned", async () => {
    const { env: e } = env(lane(), {}, 1);
    const scores = JSON.parse(
      await runJudgeTool(
        {
          ...BASE,
          source: { rows: ROWS },
          tool: "search",
          return_fields: undefined,
          return: "scores",
        },
        e,
      ),
    );
    expect(scores.scores).toHaveLength(4);
    expect(scores.scores[0].ref).toEqual({ inline: 0 });
    const many = Array.from({ length: 80 }, (_, i) => ({
      roles: [`SDR @ HubSpot (2025-10 to now)`],
      education: [],
      n: i,
    }));
    const out = JSON.parse(
      await runJudgeTool(
        {
          ...BASE,
          source: { rows: many },
          tool: "search",
          return_fields: undefined,
          return: "counts",
        },
        { ...e, rails: { ...rails(), budget: { ...rails().budget, max_rows_per_call: 100 } } },
      ),
    );
    expect(out.unknown).toBe(80);
    expect(out.unknown_rows).toHaveLength(80);
  });

  test("the rail is a reservation: concurrent calls cannot each read the full remainder; a spent rail refuses", async () => {
    const { env: e, spent } = env(lane(30, 500), {}, 0.002); // three estimates fit the rail, the fourth does not
    const args = { ...BASE, return: "counts" as const };
    const results = await Promise.all([
      runJudgeTool(args, e),
      runJudgeTool(args, e),
      runJudgeTool(args, e),
      runJudgeTool(args, e),
    ]);
    const refused = results.filter((r) => r.includes("judge budget"));
    expect(refused).toHaveLength(1);
    expect(spent()).toBeLessThanOrEqual(0.002);
  });

  test("a bad call id, a non-JSON result, a missing row list are named; an abstaining judge reports and never throws", async () => {
    const { env: e } = env(lane());
    expect(await runJudgeTool({ ...BASE, source: { call_id: "nope" } }, e)).toContain(
      'no completed tool call "nope"',
    );
    const { env: e2 } = env(lane(), {
      callResult: () => ({ tool: "search", result: "plain text" }),
    });
    expect(await runJudgeTool(BASE, e2)).toContain("is not JSON");
    const { env: e3 } = env(lane(), {
      callResult: () => ({ tool: "search", result: '{"output":{"total":3}}' }),
    });
    expect(await runJudgeTool(BASE, e3)).toContain("no row list found");
    const down = new JudgeLane({
      policies: [],
      client: async () => ({ ok: false, error: "boom", class: "transient", latencyMs: 1 }),
      pricePerMtok: 1,
      model: "m",
    });
    const { env: e4 } = env(down);
    const out = JSON.parse(
      await runJudgeTool(
        { ...BASE, source: { rows: ROWS }, tool: "search", return_fields: undefined },
        e4,
      ),
    );
    expect(out.abstained).toBe(4);
    expect(out.matched).toBe(0);
  });
});

describe("registration and the run loop", () => {
  test("no rails → no judge tool; rails without egress → no judgeTool in config; both → the tool exists, not idempotent", () => {
    const base = {
      workspace: "/tmp/ws",
      exaKey: "x",
      codeCli: ["codex"],
      selfCmd: ["delta"],
      subagentDepth: 0,
    };
    expect(builtinTools(base).has("judge")).toBe(false);
    const t = builtinTools({ ...base, judgeTool: true }).get("judge");
    expect(t?.idempotent).toBe(false);
    expect(t?.readonly).toBeUndefined();
    const ws = mkdtempSync(join(tmpdir(), "delta-judge-tool-"));
    writeFileSync(join(ws, "judge.json"), JSON.stringify(FILE));
    expect(loadConfig({ DELTA_WORKSPACE: ws, DELTA_JUDGE_KEY: "k" }).judgeTool).toBeUndefined();
    const on = loadConfig({ DELTA_WORKSPACE: ws, DELTA_JUDGE_KEY: "k", DELTA_JUDGE_EGRESS: "1" });
    expect(on.judgeTool?.enabled).toBe(true);
  });

  test("end to end: fetch, then judge the fetch by call id, on a result large enough to have spilled; cost lands on the run; the ledger is the events table", async () => {
    const ws = mkdtempSync(join(tmpdir(), "delta-judge-tool-run-"));
    // 60 rows with a fat filler field: the tool result is capped and spilled, the judge must see it whole
    const rows = Array.from({ length: 60 }, (_, i) => ({
      ...ROWS[i % 4],
      filler: "f".repeat(600),
      n: i,
    }));
    const search: ToolDef = {
      name: "search",
      description: "s",
      parameters: { type: "object", properties: {} },
      idempotent: true,
      execute: async () => JSON.stringify({ output: { data: rows } }),
    };
    const fc = fakeClient(TABLE);
    const l = new JudgeLane({
      policies: [],
      client: fc.client,
      pricePerMtok: 1,
      model: "jev-1.13.0",
    });
    let turn = 0;
    let judgeResult = "";
    const chat = async (req: { messages: { role: string; content?: string }[] }) => {
      turn++;
      if (turn === 1) return toolCallResult("search", {}, "call_s1");
      if (turn === 2)
        return toolCallResult(
          "judge",
          { ...BASE, source: { call_id: "call_s1" }, return: "counts" },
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
    const r = { ...rails(), budget: { ...rails().budget, max_rows_per_call: 100 } };
    const deps = makeDeps(chat as never, tools, {
      workspace: ws,
      judge: l,
      judgeTool: r,
      judgePricePerMtok: 1,
      toolResultCap: 20_000,
    });
    const queue = new Queue(deps);
    const done = await queue.wait(queue.enqueue({ input: "find SDRs" }).id);
    expect(done.status).toBe("done");
    const out = JSON.parse(judgeResult);
    expect(out.rows_in).toBe(60); // the whole spilled result, not the capped head+tail
    expect(out.matched).toBe(15);
    expect(JSON.parse(done.usage ?? "{}").costUsd).toBeGreaterThanOrEqual(0.001);
    const ev = (
      deps.db
        .query("SELECT data FROM events WHERE run_id = ? AND type = 'judge.decision'")
        .all(done.id) as { data: string }[]
    ).map((x) => JSON.parse(x.data));
    expect(ev).toHaveLength(1);
    expect(ev[0].call_id).toBe("call_s1");
    expect(ev[0].cost_usd).toBeGreaterThan(0);
  });
});
