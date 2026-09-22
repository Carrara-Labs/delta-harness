// SPDX-License-Identifier: Apache-2.0
// The agent-callable `judge` tool (slice 2). The rails are the operator's, the design is the
// agent's, the executor is slice 1's. Load-bearing: a source is a handle of THIS run and the
// RESOLVED source decides the field list; a question may only name fields the judge is given;
// missing, clipped or truncated evidence is unknown, never a no; spend is reserved on one rail
// shared by both lanes, sized from the exact outbound requests, persisted on the run row; a
// lane without the rails has no tool at all.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtinTools } from "../src/builtins";
import { loadConfig } from "../src/config";
import { bindRow, JudgeLane, parseJudgeFile, projectRow } from "../src/judge";
import type { JudgeResult } from "../src/judge-providers";
import type { RecipeDefinition, RecipeStore } from "../src/judge-recipes";
import { recipeHash } from "../src/judge-recipes";
import { parseJudgeToolArgs, runJudgeTool, validateFields } from "../src/judge-tool";
import { Queue } from "../src/queue";
import { registerSecretValue, resetSecretRegistry } from "../src/scrub";
import type { JudgeRail, ToolDef } from "../src/tools";
import { fakeProvider } from "./_judge-fakes";
import { makeDeps, textResult, toolCallResult } from "./helpers";

const FILE = {
  version: 1,
  tool: {
    enabled: true,
    fields: {
      search: ["headline", "location", "roles", "education", "person.name"],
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
  opts: { delayMs?: number; tokens?: number; failFirst?: boolean } = {},
) {
  const requests: {
    state: { ask: string; rows: Record<string, unknown>[] };
    questions: Record<string, { instructions: string }>;
  }[] = [];
  const client = async (batch: {
    ask: string;
    rows: Record<string, unknown>[];
    questions: Record<string, unknown>;
  }): Promise<JudgeResult> => {
    const s = batch;
    const questions = batch.questions;
    requests.push({ state: { ask: s.ask, rows: s.rows }, questions: questions as never });
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    if (opts.failFirst && requests.length === 1)
      return { ok: false, error: "gateway timeout", class: "timeout", latencyMs: 1 };
    const scores: Record<string, number> = {};
    for (const id of Object.keys(questions)) {
      const [qn, j] = id.split("__");
      const h = String((s.rows[Number(j)]?.roles as string[] | undefined)?.[0] ?? "");
      scores[id] = table[h]?.[qn ?? ""] ?? 0.5;
    }
    return {
      ok: true,
      scores,
      costUsd: 0,
      inputTokens: opts.tokens ?? 1_000,
      model: "jev-1.13.0",
      modelMatched: true,
      latencyMs: 1,
    };
  };
  return { client, requests };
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

/** A real rail: reserve-or-nothing against a cap, settle to the charge. */
function makeRail(cap: number) {
  let spent = 0;
  const rail: JudgeRail = {
    reserve: (usd) => {
      if (usd > cap - spent) return 0;
      spent += usd;
      return usd;
    },
    settle: (granted, charged) => {
      spent += charged - granted;
    },
  };
  return { rail, spent: () => spent };
}

function env(lane: JudgeLane, over: Partial<Parameters<typeof runJudgeTool>[1]> = {}, cap = 0.01) {
  const events: { call: unknown[]; decision: Record<string, unknown>[] } = {
    call: [],
    decision: [],
  };
  const { rail, spent } = makeRail(cap);
  return {
    events,
    spent,
    env: {
      lane,
      rails: rails(),
      pricePerMtok: 1,
      rail,
      callResult: (id: string) =>
        id === "call_7"
          ? { tool: "search", result: JSON.stringify({ output: { data: ROWS } }) }
          : id === "call_p"
            ? { tool: "private_search", result: JSON.stringify({ output: { data: ROWS } }) }
            : null,
      emitCall: (a: unknown) => events.call.push(a),
      emitDecision: (a: Record<string, unknown>) => events.decision.push(a),
      ...over,
    },
  };
}
const lane = (opts: { delayMs?: number; tokens?: number; failFirst?: boolean } = {}) =>
  new JudgeLane({
    policies: [],
    provider: fakeProvider(fakeClient(TABLE, opts).client, 1, "jev-1.13.0"),
  });

describe("projection keys and binding", () => {
  test("a dot path flattens to one key the question can name; clipped fields are listed", () => {
    const p = projectRow(
      {
        person: { name: "Ann" },
        roles: Array.from({ length: 30 }, (_, i) => `r${i}`),
        headline: "h",
      },
      ["person.name", "roles", "headline"],
    );
    expect(p.person_name).toBe("Ann");
    expect((p.roles as unknown[]).length).toBe(20);
    expect(p._clipped).toEqual(["roles"]);
    expect(bindRow("Is `row.person.name` French? Look at `row`.", 2)).toBe(
      "Is `rows[2].person_name` French? Look at `rows[2]`.",
    );
  });
});

describe("round 4 edges", () => {
  test("a returned row is bounded structurally: always valid JSON, trailing fields dropped and flagged", async () => {
    const { boundData } = await import("../src/judge-tool");
    const wide = { a: "x".repeat(2_000), b: "y".repeat(2_000), c: "z".repeat(2_000) };
    const b = boundData(wide, 4_800);
    expect(JSON.parse(JSON.stringify(b))).toEqual(b);
    expect(b.c).toBeUndefined();
    expect(b._truncated).toBe(true);
    expect(JSON.stringify(b).length).toBeLessThanOrEqual(4_800);
    expect(boundData({ a: "short" }, 4_800)).toEqual({ a: "short" });
  });
});

describe("round 3 edges", () => {
  test("flattened-key collisions are refused; criteria references bind and count as dependencies; nested clipping is flagged", async () => {
    const r = rails();
    expect(() =>
      parseJudgeToolArgs(
        {
          ...BASE,
          judge_fields: ["person.name", "person_name"],
          questions: { q: { instructions: "x" } },
          combine: undefined,
        },
        r,
      ),
    ).toThrow("collide after flattening");
    expect(() =>
      parseJudgeFile(
        JSON.stringify({
          version: 1,
          policies: {
            p: {
              on: "tool.result",
              tool: "t",
              rows: "r",
              row_fields: ["a.b", "a_b"],
              ask: { literal: "x" },
              questions: { q: { instructions: "x" } },
            },
          },
        }),
      ),
    ).toThrow("collide after flattening");
    // a reference inside criteria is a dependency too
    expect(() =>
      parseJudgeToolArgs(
        {
          ...BASE,
          questions: {
            q: {
              instructions: "Is it an SDR?",
              criteria: { true: "`row.location` is US", false: "no" },
            },
          },
          combine: undefined,
        },
        r,
      ),
    ).toThrow('question "q" names row.location');
    const fc = fakeClient(TABLE);
    const l = new JudgeLane({ policies: [], provider: fakeProvider(fc.client, 1, "m") });
    const { env: e } = env(l);
    await runJudgeTool(
      {
        ...BASE,
        questions: {
          is_sdr: {
            instructions: "Is it an SDR?",
            criteria: { true: "`row.roles` shows SDR", false: "no" },
          },
        },
        combine: { all: ["is_sdr"] },
        return: "counts",
      },
      e,
    );
    expect(JSON.stringify(fc.requests[0]?.questions)).toContain("`rows[0].roles`");
    // nested arrays past the item cap, and deep omissions, count as clipped
    const p = projectRow({ x: { items: Array.from({ length: 30 }, (_, i) => i) } }, ["x"]);
    expect(p._clipped).toEqual(["x"]);
    const deep = projectRow(
      {
        y: Array.from({ length: 5 }, () => ({ z: Array.from({ length: 200 }, (_, i) => ({ i })) })),
      },
      ["y"],
    );
    expect(deep._clipped).toEqual(["y"]);
  });
});

describe("judge.json tool rails", () => {
  test("the one-liner: judge({source, ask}) uses the operator's default recipe and the tool's whole allowlist", async () => {
    const def: RecipeDefinition = {
      judge_fields: ["roles", "education"],
      questions: QUESTIONS,
      combine: { all: ["is_sdr", "degree_2023_plus"] },
      threshold: 0.5,
      return: "matches",
    };
    const h = recipeHash(def);
    const store: RecipeStore = {
      runId: "run-1",
      load: (name) => {
        if (name !== "fits") throw new Error(`no recipe named "${name}"`);
        return {
          name,
          purpose: "p",
          definition: def,
          hash: h,
          status: "promoted",
          author_run: "bundle",
        };
      },
      save: () => {
        throw new Error("no");
      },
      list: () => [],
    };
    const withDefault = parseJudgeFile(
      JSON.stringify({
        ...FILE,
        tool: { ...FILE.tool, recipes: { promoted: { fits: h }, default: "fits" } },
      }),
    ).tool!;
    let reads = 0;
    const { env: e, events } = env(lane(), {
      recipes: store,
      rails: withDefault,
      callResult: (id: string) => {
        reads++;
        return id === "call_7"
          ? { tool: "search", result: JSON.stringify({ output: { data: ROWS } }) }
          : null;
      },
    });
    const out = JSON.parse(await runJudgeTool({ source: { call_id: "call_7" }, ask: BASE.ask }, e));
    expect(reads).toBe(1); // the field default and the source share one journal read
    expect(out.recipe).toEqual({
      name: "fits",
      hash: h,
      status: "promoted",
      adapted: false,
      effective_hash: h,
    });
    expect(out.matched + out.rejected + out.unknown).toBe(4);
    expect((events.decision.at(-1) as Record<string, unknown>).recipe_status).toBe("promoted");
    // no judge_fields, no default questions: the allowlist fills the fields, the questions are the caller's
    const { env: e2 } = env(lane(), { recipes: store });
    const own = JSON.parse(
      await runJudgeTool(
        { source: { call_id: "call_7" }, ask: BASE.ask, questions: QUESTIONS },
        e2,
      ),
    );
    expect(own.matched + own.rejected + own.unknown).toBe(4);
    // no questions and no default configured: named clearly
    expect(await runJudgeTool({ source: { call_id: "call_7" }, ask: BASE.ask }, e2)).toContain(
      "questions",
    );
    // inline rows with no judge_fields: the `*` list applies (headline, email allowed there)
    const inl = JSON.parse(
      await runJudgeTool(
        {
          source: { rows: ROWS },
          ask: BASE.ask,
          questions: { q: { instructions: "Does `row` fit?" } },
        },
        e2,
      ),
    );
    expect(inl.matched + inl.rejected + inl.unknown).toBe(4);
    // rails: default must be promoted
    expect(() =>
      parseJudgeFile(
        JSON.stringify({ ...FILE, tool: { ...FILE.tool, recipes: { default: "fits" } } }),
      ),
    ).toThrow("must be a promoted recipe");
  });

  test("an unnamed question is unknown when a judged field was clipped or dropped whole by the row cap, decided when a field is merely absent on the tier (codex)", async () => {
    const { env: e } = env(lane());
    const rows = [
      { headline: "SDR at Glean", roles: Array.from({ length: 40 }, (_, i) => `role ${i}`) }, // clipped to 20: unknown
      { headline: "SDR at Glean" }, // roles absent on this tier: decidable on the headline
      // roles fits (the judge scores this row LOW: its first role is "Recruiter") but the
      // education array overflows the row cap and is dropped whole: lost evidence, so the low
      // score must NOT become a rejection (losing more evidence never enables a no)
      {
        headline: "Product manager",
        roles: ["Recruiter", ...Array.from({ length: 19 }, () => "y".repeat(300))],
        location: "l".repeat(1_500),
        education: Array.from({ length: 20 }, () => "e".repeat(300)),
      },
    ];
    const out = JSON.parse(
      await runJudgeTool(
        {
          source: { rows },
          tool: "search",
          ask: "x",
          judge_fields: ["headline", "roles", "location", "education"],
          questions: { is_sdr: { instructions: "Does `row` show any SDR experience?" } },
          return: "counts",
        },
        e,
      ),
    );
    expect(out.unknown).toBe(2);
    expect(out.rejected).toBe(0);
    expect(out.matched + out.rejected).toBe(1);
  });

  test("recipes rails: defaults, strict keys, promoted hashes", () => {
    expect(rails().recipes).toEqual({ drafts: "own", promoted: {} });
    const withR = (recipes: unknown) =>
      parseJudgeFile(JSON.stringify({ ...FILE, tool: { ...FILE.tool, recipes } })).tool?.recipes;
    expect(withR({ drafts: "all", promoted: { fits: "a".repeat(64) } })).toEqual({
      drafts: "all",
      promoted: { fits: "a".repeat(64) },
    });
    expect(() => withR({ drafts: "some" })).toThrow("recipes.drafts");
    expect(() => withR({ promoted: { fits: "nothex" } })).toThrow("sha256");
    expect(() => withR({ promoted: { "Bad Name": "a".repeat(64) } })).toThrow("bad name");
    expect(() => withR({ auto_promote: true })).toThrow("unknown key");
  });

  test("parse with defaults; an enabled tool needs a fields list; bad numbers named", () => {
    const r = rails();
    expect(r.budget.max_questions).toBe(4);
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
  });
});

describe("arguments and field authorization", () => {
  test("shape rules, with a message the agent can act on", () => {
    const r = rails();
    expect(parseJudgeToolArgs(BASE, r).threshold).toBe(0.5);
    expect(() => parseJudgeToolArgs({ ...BASE, source: {} }, r)).toThrow(
      "exactly one of call_id or rows",
    );
    expect(() => parseJudgeToolArgs({ ...BASE, combine: { all: ["toString"] } }, r)).toThrow(
      "known question or check ids",
    );
    expect(() =>
      parseJudgeToolArgs({ ...BASE, combine: { all: ["is_sdr"], any: ["is_sdr"] } }, r),
    ).toThrow("combine must be");
    expect(() => parseJudgeToolArgs({ ...BASE, threshold: 1 }, r)).toThrow("threshold");
    expect(() =>
      parseJudgeToolArgs({ ...BASE, source: { rows: Array.from({ length: 201 }, () => ({})) } }, r),
    ).toThrow("at most 200 rows");
    // a question may only name fields the judge is given
    expect(() =>
      parseJudgeToolArgs(
        { ...BASE, questions: { q: { instructions: "Is `row.location` in the US?" } } },
        r,
      ),
    ).toThrow('question "q" names row.location which is not a judged or derived field');
  });

  test("the RESOLVED source decides the field list: omitting or misnaming `tool` cannot widen it", async () => {
    const { env: e } = env(lane());
    expect(
      await runJudgeTool(
        {
          ...BASE,
          source: { call_id: "call_p" },
          judge_fields: ["headline", "email"],
          return_fields: ["email"],
          questions: { q: { instructions: "Is `row.email` corporate?" } },
          combine: undefined,
        },
        e,
      ),
    ).toContain("not allowed by the operator for private_search: email");
    expect(
      await runJudgeTool(
        {
          ...BASE,
          source: { call_id: "call_p" },
          tool: "search",
          judge_fields: ["roles"],
          questions: { q: { instructions: "Does `row.roles` show an SDR?" } },
          combine: undefined,
        },
        e,
      ),
    ).toContain("not allowed by the operator for private_search: roles");
    expect(
      validateFields(
        parseJudgeToolArgs(
          {
            ...BASE,
            source: { rows: ROWS },
            judge_fields: ["email"],
            return_fields: undefined,
            questions: { q: { instructions: "x" } },
            combine: undefined,
          },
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
            questions: { q: { instructions: "x" } },
            combine: undefined,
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
  test("matches, rejected, unknown; return_fields only; refs bind per row; questions scrubbed; the charge is the metered cost", async () => {
    resetSecretRegistry();
    registerSecretValue("TOKEN", "tok_secret_value");
    const fc = fakeClient(TABLE);
    const l = new JudgeLane({
      policies: [],
      provider: fakeProvider(fc.client, 1, "jev-1.13.0"),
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
    expect(out.matched).toBe(1);
    expect(out.rejected).toBe(2);
    expect(out.unknown).toBe(1);
    expect(out.unknown_rows).toEqual([{ i: 3, missing: ["education"] }]);
    expect(out.matches[0].data).toEqual({ headline: "BDR at Rippling" });
    expect(JSON.stringify(out)).not.toContain("@x.io");
    expect(spent()).toBeCloseTo(0.001, 6); // 1,000 metered tokens at $1/Mtok, the reservation released
    expect(events.decision[0]?.origin).toBe("tool");
    expect(events.decision[0]?.reserved_usd).toBeGreaterThan(0);
    const req = fc.requests[0];
    if (!req) throw new Error("no request");
    expect(req.questions.is_sdr__1?.instructions).toContain("`rows[1].roles`");
    expect(JSON.stringify(req.questions)).not.toContain("tok_secret_value");
    resetSecretRegistry();
  });

  test("evidence: a question needs EVERY named field whole; a clipped array or a cap-dropped field is incomplete", async () => {
    const { env: e } = env(lane());
    const two = {
      instructions:
        "Does `row.roles` and `row.education` together show a 2023+ grad in an SDR role?",
    };
    const out = JSON.parse(
      await runJudgeTool({ ...BASE, questions: { both: two }, combine: { all: ["both"] } }, e),
    );
    expect(out.unknown).toBe(2);
    const anyOut = JSON.parse(
      await runJudgeTool(
        { ...BASE, combine: { any: ["is_sdr", "degree_2023_plus"] }, return: "counts" },
        e,
      ),
    );
    expect(anyOut.matched).toBe(3);
    expect(anyOut.unknown).toBe(1);
    // a 30-role history is clipped to 12: incomplete for a question about roles → unknown, not a no
    const long = [
      { roles: Array.from({ length: 30 }, (_, i) => `Role ${i} @ X`), education: ["BS 2024"] },
    ];
    const clipped = JSON.parse(
      await runJudgeTool(
        {
          ...BASE,
          source: { rows: long },
          tool: "search",
          return_fields: undefined,
          questions: { is_sdr: QUESTIONS.is_sdr },
          combine: { all: ["is_sdr"] },
        },
        e,
      ),
    );
    expect(clipped.unknown).toBe(1);
    expect(clipped.unknown_rows[0].missing).toEqual(["roles"]);
    // a field pushed past the row cap is incomplete (two 20-item arrays at the item cap overflow it)
    const big = [
      {
        roles: Array.from({ length: 20 }, () => "r".repeat(300)),
        location: "l".repeat(1_500),
        education: Array.from({ length: 20 }, () => "e".repeat(300)),
      },
    ];
    const dropped = JSON.parse(
      await runJudgeTool(
        {
          ...BASE,
          source: { rows: big },
          tool: "search",
          judge_fields: ["roles", "location", "education"],
          return_fields: undefined,
          questions: { degree_2023_plus: QUESTIONS.degree_2023_plus },
          combine: { all: ["degree_2023_plus"] },
        },
        e,
      ),
    );
    expect(dropped.unknown).toBe(1);
    expect(dropped.unknown_rows[0].missing).toEqual(["education"]);
  });

  test("the reservation is sized from the outbound requests, questions included; a dispatched failure is charged conservatively", async () => {
    const { env: e, spent } = env(lane({ tokens: 10 }), {}, 1);
    const short = await runJudgeTool({ ...BASE, return: "counts" }, e);
    expect(JSON.parse(short).matched).toBe(1);
    const shortDecision = e.emitDecision as unknown; // (events captured below)
    void shortDecision;
    const { env: e2, events: ev2 } = env(lane({ tokens: 10 }), {}, 1);
    const longQ = { instructions: `Does \`row.roles\` show an SDR? ${"context ".repeat(150)}` };
    await runJudgeTool(
      {
        ...BASE,
        questions: { is_sdr: longQ, degree_2023_plus: QUESTIONS.degree_2023_plus },
        return: "counts",
      },
      e2,
    );
    const { env: e1, events: ev1 } = env(lane({ tokens: 10 }), {}, 1);
    await runJudgeTool({ ...BASE, return: "counts" }, e1);
    expect(Number(ev2.decision[0]?.reserved_usd)).toBeGreaterThan(
      Number(ev1.decision[0]?.reserved_usd) * 3,
    );
    // a timeout after dispatch (not ours) is charged at the request's size, not zero
    const { env: e3, spent: spent3 } = env(lane({ failFirst: true }), {}, 1);
    const out3 = JSON.parse(await runJudgeTool({ ...BASE, return: "counts" }, e3));
    expect(out3.abstained).toBeGreaterThan(0);
    expect(spent3()).toBeGreaterThan(0);
    expect(spent()).toBeGreaterThan(0);
  });

  test("the rail admits all of a call or none; concurrent calls cannot each read the full remainder", async () => {
    const { env: e, spent } = env(lane({ delayMs: 30, tokens: 300 }), {}, 0.0012);
    const args = { ...BASE, return: "counts" as const };
    const results = await Promise.all([
      runJudgeTool(args, e),
      runJudgeTool(args, e),
      runJudgeTool(args, e),
      runJudgeTool(args, e),
    ]);
    expect(results.filter((r) => r.includes("judge budget"))).toHaveLength(1);
    expect(spent()).toBeLessThanOrEqual(0.0012);
  });

  test("a declared bulk wrapper on the source tool's policy is honoured by call id at both tiers (codex)", async () => {
    const f = parseJudgeFile(
      JSON.stringify({
        version: 1,
        policies: {
          p: {
            on: "tool.result",
            tool: "search",
            rows: ["output.data"],
            bulk: "_bulk",
            row_fields: ["roles", "education", "headline"],
            ask: { literal: "x" },
            questions: { q: { instructions: "Does `row` fit?" } },
          },
        },
      }),
    );
    const { client, requests } = fakeClient(TABLE);
    const l = new JudgeLane({
      policies: f.policies,
      provider: fakeProvider(client, 1, "jev-1.13.0"),
    });
    // slim bulk: one object per match list; an empty and a two-match list abstain as empty
    const slim = { _bulk: true, output: { data: [[ROWS[0]], [], [ROWS[1], ROWS[2]], [ROWS[3]]] } };
    const { env: e1, events } = env(l, {
      callResult: () => ({ tool: "search", result: JSON.stringify(slim) }),
    });
    const out = JSON.parse(await runJudgeTool({ ...BASE, return_fields: undefined }, e1));
    expect(out.abstained).toBe(2);
    expect(out.matched + out.rejected + out.unknown).toBe(2);
    expect(events.decision[0]?.rows_empty).toBe(2);
    expect(requests.flatMap((r) => r.state.rows).map((r) => r.roles)).toEqual([
      ROWS[0]?.roles,
      ROWS[3]?.roles,
    ]);
    // columnar bulk: one tuple per match list, zipped by the header; an array-valued column
    // reaches the judge whole, never nested one level deeper
    requests.length = 0;
    const cols = {
      _bulk: "yes",
      output: {
        data: [[[["SDR @ Glean (2026-03 to now)"], ["BA 2019"]]], []],
        data_columns: ["roles", "education"],
      },
    };
    const { env: e2 } = env(l, {
      callResult: () => ({ tool: "search", result: JSON.stringify(cols) }),
    });
    const out2 = JSON.parse(await runJudgeTool({ ...BASE, return_fields: undefined }, e2));
    expect(out2.abstained).toBe(1);
    expect(requests[0]?.state.rows[0]?.roles).toEqual(["SDR @ Glean (2026-03 to now)"]);
    expect(out2.matched + out2.rejected + out2.unknown).toBe(1);
  });

  test("the shelf: list stands alone, a recipe is a base the arguments replace, a save follows a decided run, unknown-only refuses", async () => {
    const shelf = new Map<string, { def: RecipeDefinition; status: "promoted" | "draft" }>();
    const store: RecipeStore = {
      runId: "run-1",
      load: (name) => {
        const r = shelf.get(name);
        if (!r) throw new Error(`no recipe named "${name}"`);
        return {
          name,
          purpose: "p",
          definition: r.def,
          hash: recipeHash(r.def),
          status: r.status,
          author_run: "run-1",
        };
      },
      save: (name, _purpose, def) => {
        if (shelf.has(name)) throw new Error(`recipe "${name}" exists`);
        shelf.set(name, { def, status: "draft" });
        return { hash: recipeHash(def) };
      },
      list: () =>
        [...shelf].map(([name, r]) => ({
          name,
          purpose: "p",
          status: r.status,
          usable: true,
          own: true,
        })),
    };
    const { env: e, events } = env(lane(), { recipes: store });
    // list stands alone
    expect(await runJudgeTool({ list: true, ask: "x" }, e)).toContain("takes no other arguments");
    expect(JSON.parse(await runJudgeTool({ list: true }, e))).toEqual({ recipes: [] });
    // a run that decided rows, then saved: the effective definition, not the raw arguments
    const out = JSON.parse(
      await runJudgeTool(
        { ...BASE, save: { name: "sdr-2023", purpose: "US SDRs with a recent degree" } },
        e,
      ),
    );
    expect(out.matched + out.rejected).toBeGreaterThan(0);
    expect(out.save.name).toBe("sdr-2023");
    expect(out.save.coverage.matched).toBe(out.matched);
    const saved = shelf.get("sdr-2023")?.def;
    expect(saved?.judge_fields).toEqual(BASE.judge_fields);
    expect(saved?.threshold).toBe(0.5);
    expect(saved?.return).toBe("matches");
    expect(JSON.parse(await runJudgeTool({ list: true }, e)).recipes[0]?.name).toBe("sdr-2023");
    // reuse by name: only source and ask given; the decision carries the recipe and its hash
    const again = JSON.parse(
      await runJudgeTool({ source: { call_id: "call_7" }, ask: BASE.ask, recipe: "sdr-2023" }, e),
    );
    expect(again.matched).toBe(out.matched);
    expect(again.recipe).toEqual({
      name: "sdr-2023",
      hash: out.save.hash,
      status: "draft",
      adapted: false,
      effective_hash: out.save.hash,
    });
    const dec = events.decision.at(-1) as Record<string, unknown>;
    expect(dec.recipe).toBe("sdr-2023");
    expect(dec.recipe_adapted).toBe(false);
    // adapted: the threshold replaces the recipe's, the effective hash differs, the base hash stays
    const adapted = JSON.parse(
      await runJudgeTool(
        { source: { call_id: "call_7" }, ask: BASE.ask, recipe: "sdr-2023", threshold: 0.8 },
        e,
      ),
    );
    expect(adapted.recipe.adapted).toBe(true);
    expect(adapted.recipe.hash).toBe(out.save.hash);
    expect(adapted.recipe.effective_hash).not.toBe(out.save.hash);
    // a recipe never widens the rails: a field the operator does not allow is refused at use
    shelf.set("wide", {
      def: {
        ...saved!,
        judge_fields: ["email"],
        questions: { q: { instructions: "Does `row` fit?" } },
        combine: undefined,
      },
      status: "promoted",
    });
    expect(
      await runJudgeTool({ source: { call_id: "call_7" }, ask: "x", recipe: "wide" }, e),
    ).toContain("not allowed by the operator");
    expect(
      await runJudgeTool({ source: { call_id: "call_7" }, ask: "x", recipe: "nope" }, e),
    ).toContain("no recipe named");
    // a store that somehow yields an extra key: only the definition keys reach the arguments
    shelf.set("smug", {
      def: { ...saved!, source: { call_id: "call_p" }, ask: "stolen" } as RecipeDefinition,
      status: "draft",
    });
    // with the argument OMITTED, the smuggled value must not fill it in
    expect(await runJudgeTool({ ask: BASE.ask, recipe: "smug" }, e)).toContain(
      "source is required",
    );
    expect(await runJudgeTool({ source: { call_id: "call_7" }, recipe: "smug" }, e)).toContain(
      "ask must be",
    );
    expect(await runJudgeTool({ ...BASE, save: { name: "Bad" } }, e)).toContain("save must be");
    // a save after a judge outage (every row abstained) is refused, the judgment still returned
    const down = new JudgeLane({
      policies: [],
      provider: fakeProvider(
        async () => ({ ok: false, error: "boom", class: "request", latencyMs: 1 }),
        1,
        "m",
      ),
    });
    const { env: e2 } = env(down, { recipes: store });
    const o2 = JSON.parse(
      await runJudgeTool({ ...BASE, save: { name: "never", purpose: "x" } }, e2),
    );
    expect(o2.abstained).toBe(4);
    expect(o2.save.error).toContain("not saved");
    expect(shelf.has("never")).toBe(false);
    // no shelf in this context
    const { env: e3 } = env(lane());
    expect(await runJudgeTool({ list: true }, e3)).toContain("no recipe shelf");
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
      provider: fakeProvider(
        async () => ({ ok: false, error: "boom", class: "request", latencyMs: 1 }),
        1,
        "m",
      ),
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
    expect(
      loadConfig({ DELTA_WORKSPACE: ws, DELTA_JUDGE_KEY: "k", DELTA_JUDGE_EGRESS: "1" }).judgeTool
        ?.enabled,
    ).toBe(true);
  });

  test("end to end: fetch, judge the spilled fetch by call id, cost on the run, the rail persisted on the run row", async () => {
    const ws = mkdtempSync(join(tmpdir(), "delta-judge-tool-run-"));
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
      provider: fakeProvider(fc.client, 1, "jev-1.13.0"),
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
      toolResultCap: 20_000,
    });
    const queue = new Queue(deps);
    const done = await queue.wait(queue.enqueue({ input: "find SDRs" }).id);
    expect(done.status).toBe("done");
    const out = JSON.parse(judgeResult);
    expect(out.rows_in).toBe(60); // the whole spilled result, not the capped head+tail
    expect(out.matched).toBe(15);
    const usage = JSON.parse(done.usage ?? "{}");
    expect(usage.costUsd).toBeGreaterThanOrEqual(0.001);
    expect(usage.judgeUsd).toBeCloseTo(0.001 * 12, 6); // 12 batches of 5, 1,000 tokens each, persisted on the run row
    const ev = (
      deps.db
        .query("SELECT data FROM events WHERE run_id = ? AND type = 'judge.decision'")
        .all(done.id) as { data: string }[]
    ).map((x) => JSON.parse(x.data));
    expect(ev).toHaveLength(1);
    expect(ev[0].call_id).toBe("call_s1");
  });

  test("the shadow lane shares the rail: with the per-run judge budget spent, a shadow decision is skipped as budget", async () => {
    const ws = mkdtempSync(join(tmpdir(), "delta-judge-shadow-rail-"));
    const search: ToolDef = {
      name: "search",
      description: "s",
      parameters: { type: "object", properties: {} },
      idempotent: true,
      execute: async () => JSON.stringify({ output: { data: ROWS } }),
    };
    const [policy] = parseJudgeFile(
      JSON.stringify({
        version: 1,
        policies: {
          p: {
            on: "tool.result",
            tool: "search",
            rows: "output.data",
            row_fields: ["roles"],
            ask: { literal: "x" },
            questions: { fits: { instructions: "Does `row` fit?" } },
          },
        },
      }),
    ).policies;
    if (!policy) throw new Error("policy");
    const l = new JudgeLane({
      policies: [policy],
      provider: fakeProvider(fakeClient(TABLE).client, 1, "m"),
    });
    let turn = 0;
    const chat = async () =>
      turn++ === 0 ? toolCallResult("search", {}, "c1") : textResult("done");
    // a rail with a $0 ceiling: the shadow lane must abstain, never spend
    const r = { ...rails(), budget: { ...rails().budget, max_cost_per_run_usd: 0 } };
    const deps = makeDeps(chat as never, new Map([["search", search]]), {
      workspace: ws,
      judge: l,
      judgeTool: r,
    });
    const queue = new Queue(deps);
    const done = await queue.wait(queue.enqueue({ input: "x" }).id);
    const ev = (
      deps.db
        .query("SELECT data FROM events WHERE run_id = ? AND type = 'judge.decision'")
        .all(done.id) as { data: string }[]
    ).map((x) => JSON.parse(x.data));
    expect(ev).toHaveLength(1);
    expect(ev[0].skipped).toBe("budget");
  });
});
