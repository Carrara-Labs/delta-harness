// Function-based evaluation beside the judge: derive computes what a language model gets wrong
// (dates, counts, lengths, sums) from the full row; checks are boolean rules; both are unknown on
// anything missing or malformed, never a no.
import { describe, expect, test } from "bun:test";
import {
  buildRequest,
  classifyRow,
  JudgeLane,
  type JudgePolicy,
  parseJudgeFile,
  projectRow,
  tagResult,
} from "../src/judge";
import { deriveRow, parseChecks, parseDerive, refsOf, runChecks } from "../src/judge-checks";
import { normalize, recipeHash } from "../src/judge-recipes";
import { parseJudgment, parsePerCallJudgment } from "../src/judge-tool";
import { fakeProvider } from "./_judge-fakes";

const NOW = Date.UTC(2026, 8, 22); // 2026-09-22

describe("derive", () => {
  test("months and days between dates at the precision the text carries; now is an endpoint", () => {
    const d = parseDerive({
      tenure: { months_between: ["start", "now"] },
      span: { months_between: ["start", "end"] },
      age: { days_between: ["start", "end"] },
    });
    expect(deriveRow({ start: "2025-07", end: "2026-01" }, d, NOW)).toEqual({
      tenure: 14,
      span: 6,
    }); // days need day precision: absent
    expect(deriveRow({ start: "2025-07-15", end: "2025-08-01" }, d, NOW)).toEqual({
      tenure: 14,
      span: 1,
      age: 17,
    });
    expect(deriveRow({ start: Date.UTC(2026, 0, 1), end: Date.UTC(2026, 0, 31) }, d, NOW)).toEqual({
      tenure: 8,
      span: 0,
      age: 30,
    });
  });
  test("a year alone, an impossible date, a span that ends before it starts, and junk are absent", () => {
    const d = parseDerive({ t: { months_between: ["start", "now"] } });
    expect(deriveRow({ start: "2024" }, d, NOW)).toEqual({});
    expect(deriveRow({ start: "2024-13" }, d, NOW)).toEqual({});
    expect(deriveRow({ start: "2025-02-30" }, d, NOW)).toEqual({});
    expect(deriveRow({ start: "2027-01" }, d, NOW)).toEqual({}); // future start is bad data
    expect(deriveRow({ start: "March 2024" }, d, NOW)).toEqual({});
    expect(deriveRow({}, d, NOW)).toEqual({});
    expect(deriveRow({ start: "2026-09-22T10:00:00Z" }, d, NOW)).toEqual({ t: 0 });
    expect(deriveRow({ start: "2026-01 Tgarbage" }, d, NOW)).toEqual({});
    expect(deriveRow({ start: "2026-01-05T10:00" }, d, NOW)).toEqual({ t: 8 });
  });
  test("len counts code points or elements, sum adds finite numbers only, big arrays give up", () => {
    const d = parseDerive({
      chars: { len: "headline" },
      roles: { len: "experiences" },
      total: { sum: "amounts" },
    });
    expect(
      deriveRow({ headline: "héllo 👋", experiences: [1, 2, 3], amounts: [1.5, 2] }, d, NOW),
    ).toEqual({
      chars: 7,
      roles: 3,
      total: 3.5,
    });
    expect(deriveRow({ amounts: [] }, d, NOW)).toEqual({ total: 0 });
    expect(deriveRow({ headline: 42, amounts: [1, "2"] }, d, NOW)).toEqual({});
    expect(deriveRow({ experiences: new Array(1_001).fill(0) }, d, NOW)).toEqual({});
  });
  test("parse refuses unknown ops, bad shapes, too many, and bad names", () => {
    expect(() => parseDerive({ x: { avg: "a" } })).toThrow("must be one of");
    expect(() => parseDerive({ x: { months_between: ["a"] } })).toThrow("takes [field");
    expect(() => parseDerive({ x: { months_between: ["now", "now"] } })).toThrow("both endpoints");
    expect(() => parseDerive({ "bad-name": { len: "a" } })).toThrow("identifier");
    expect(() => parseDerive({ _clipped: { len: "a" } })).toThrow("not starting with _");
    expect(() => parseChecks({ constructor: { exists: "a" } })).toThrow("identifier");
    expect(() => parseDerive({ x: { len: "a", sum: "b" } })).toThrow("must be one of");
    expect(() => parseDerive({})).toThrow("non-empty");
    expect(() =>
      parseDerive(
        Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`d${i}`, { len: "a" }])),
      ),
    ).toThrow("at most 16");
  });
});

describe("checks", () => {
  test("comparisons, equality, membership and existence; missing or mistyped operands are unknown", () => {
    const c = parseChecks({
      short: { lte: ["tenure", 16] },
      senior: { gt: ["tenure", 60] },
      sf: { in: ["location", ["San Francisco", "New York"]] },
      ic: { ne: ["title", "Manager"] },
      has_school: { exists: "school" },
      flagged: { eq: ["flag", true] },
    });
    const row = { location: "New York", title: "SDR", school: "", flag: true };
    expect(runChecks(row, { tenure: 9 }, c)).toEqual({
      short: "pass",
      senior: "fail",
      sf: "pass",
      ic: "pass",
      has_school: "fail",
      flagged: "pass",
    });
    expect(runChecks({ title: 7, location: null }, {}, c)).toEqual({
      short: "unknown",
      senior: "unknown",
      sf: "unknown",
      ic: "unknown", // a number is not comparable to a string: no coercion
      has_school: "unknown", // absent is missing evidence; only a present empty value fails
      flagged: "unknown",
    });
    expect(runChecks({ school: null }, {}, c).has_school).toBe("fail");
    // a declared derived name reads the derived result only: a failed derive never falls back to
    // a row field of the same name
    expect(runChecks({ tenure: 3 }, {}, c, ["tenure"]).short).toBe("unknown");
    expect(runChecks({ tenure: "9" }, {}, c).short).toBe("unknown"); // "9" is not 9
  });
  test("parse refuses bad shapes and lists what every rule reads", () => {
    expect(() => parseChecks({ a: { lte: ["x", "16"] } })).toThrow("takes [field, number]");
    expect(() => parseChecks({ a: { in: ["x", []] } })).toThrow("takes [field, [values]]");
    expect(() => parseChecks({ a: { exists: ["x"] } })).toThrow("takes a field name");
    expect(() => parseChecks({ a: { matches: ["x", ".*"] } })).toThrow("must be one of");
    expect(
      refsOf(
        { t: { months_between: ["current_job.start", "now"] }, n: { len: "experiences" } },
        { a: { lte: ["t", 16] }, b: { exists: "school" } },
      ),
    ).toEqual(["current_job.start", "experiences", "school"]);
    // a derive reads source fields only: naming another derived value is reading a field
    expect(refsOf({ a: { len: "secret" }, secret: { len: "x" } }, undefined)).toEqual([
      "secret",
      "x",
    ]);
    expect(refsOf({ now: { len: "now" } }, undefined)).toEqual(["now"]); // now is a clock only in a date endpoint
  });
});

const policy = (over: Partial<JudgePolicy> = {}): JudgePolicy => ({
  name: "p",
  on: "tool.result",
  tool: "search",
  rows: ["output.data"],
  row_fields: ["headline", "current_job.start", "location"],
  ask: { literal: "SDRs in SF, under 16 months in role" },
  questions: { fits: { instructions: "Does `row` fit the ask?" } },
  derive: { tenure_months: { months_between: ["current_job.start", "now"] } },
  checks: { tenure_ok: { lte: ["tenure_months", 16] } },
  mode: "tag",
  threshold: { fits: 0.5 },
  batch: 5,
  max_rows: 50,
  ...over,
});

describe("the classifier with checks, derived values and three states", () => {
  const row = { headline: "SDR", current_job: { start: "2026-01" }, location: "SF" };
  test("the judge sees the derived value as a field; a failed check rejects; a missing score is unknown, never a no", () => {
    const p = policy();
    const proj = projectRow(row, p.row_fields, p.derive, NOW);
    expect(proj.tenure_months).toBe(8);
    expect(buildRequest(p, "ask", [row], NOW).rows[0]?.tenure_months).toBe(8);
    const gate = ["fits", "tenure_ok"];
    const th = () => 0.5;
    expect(classifyRow(row, { fits: 0.9 }, p, gate, "all", th, th, NOW).verdict).toBe("match");
    expect(classifyRow(row, {}, p, gate, "all", th, th, NOW).verdict).toBe("unknown");
    expect(classifyRow(row, {}, p, gate, "any", th, th, NOW).verdict).toBe("match"); // the passing check is enough under any
    const old = { ...row, current_job: { start: "2024-01" } };
    expect(classifyRow(old, { fits: 0.9 }, p, gate, "all", th, th, NOW).verdict).toBe("reject");
    expect(classifyRow(old, {}, p, gate, "all", th, th, NOW).verdict).toBe("reject"); // the check decides alone
    expect(classifyRow(old, { fits: 0.9 }, p, gate, "any", th, th, NOW).verdict).toBe("match");
    // no start date: the check is unknown, the question decides what it can
    const bare = { headline: "SDR", location: "SF" };
    expect(classifyRow(bare, { fits: 0.1 }, p, gate, "all", th, th, NOW).verdict).toBe("reject");
    expect(classifyRow(bare, { fits: 0.9 }, p, gate, "all", th, th, NOW)).toEqual({
      verdict: "unknown",
      missing: [],
    });
  });
  test("a reject cutoff below the threshold leaves the band between them unknown", () => {
    const p = policy({ checks: undefined, reject: { fits: 0.3 } });
    const v = (s: number) =>
      classifyRow(
        row,
        { fits: s },
        p,
        ["fits"],
        "all",
        () => 0.7,
        () => 0.3,
        NOW,
      ).verdict;
    expect(v(0.8)).toBe("match");
    expect(v(0.5)).toBe("unknown");
    expect(v(0.2)).toBe("reject");
  });
  test("a question may name a derived field; when the value is absent the question is unknown", () => {
    const p = policy({
      checks: undefined,
      questions: { fits: { instructions: "Is `row.tenure_months` under what the ask wants?" } },
    });
    const th = () => 0.5;
    expect(classifyRow(row, { fits: 0.9 }, p, ["fits"], "all", th, th, NOW).verdict).toBe("match");
    const noStart = { headline: "SDR", location: "SF" };
    expect(classifyRow(noStart, { fits: 0.9 }, p, ["fits"], "all", th, th, NOW)).toEqual({
      verdict: "unknown",
      missing: ["tenure_months"],
    });
  });
});

describe("policies, recipes and calls carrying checks", () => {
  const file = (policies: Record<string, unknown>) => JSON.stringify({ version: 1, policies });
  const base = {
    on: "tool.result",
    tool: "search",
    rows: "output.data",
    row_fields: ["headline", "current_job.start"],
    derive: { tenure_months: { months_between: ["current_job.start", "now"] as [string, string] } },
  };
  test("judge.json: a checks-only policy needs no ask and no questions; collisions and outside fields are refused", () => {
    const p = parseJudgeFile(
      file({
        p: { ...base, questions: {}, checks: { ok: { lte: ["tenure_months", 16] } }, mode: "tag" },
      }),
    ).policies[0];
    expect(p?.checks).toEqual({ ok: { lte: ["tenure_months", 16] } });
    expect(p?.ask).toEqual({ literal: "" });
    expect(() => parseJudgeFile(file({ p: { ...base, questions: {} } }))).toThrow("or checks");
    expect(() =>
      parseJudgeFile(
        file({
          p: {
            ...base,
            derive: { headline: { len: "headline" } },
            questions: {},
            checks: { c: { exists: "headline" } },
          },
        }),
      ),
    ).toThrow("collides with a projected field");
    expect(() =>
      parseJudgeFile(file({ p: { ...base, questions: {}, checks: { c: { exists: "school" } } } })),
    ).toThrow("not in the judged fields");
    expect(() =>
      parseJudgeFile(
        file({
          p: {
            ...base,
            questions: { c: { instructions: "?" } },
            checks: { c: { exists: "headline" } },
            ask: { literal: "x" },
          },
        }),
      ),
    ).toThrow("also a question id");
    expect(() =>
      parseJudgeFile(
        file({
          p: {
            ...base,
            questions: { q: { instructions: "?" } },
            ask: { literal: "x" },
            threshold: { q: 0.5 },
            reject: { q: 0.6 },
          },
        }),
      ),
    ).toThrow("(0, threshold.q]");
  });
  test("a checks-only policy makes no judge call and still tags every row", async () => {
    let calls = 0;
    const lane = new JudgeLane({
      policies: [],
      provider: fakeProvider(async () => {
        calls++;
        return { ok: false, error: "never", class: "request", latencyMs: 1 };
      }),
      now: () => NOW,
    });
    const p = policy({ questions: {}, threshold: undefined, ask: { literal: "" } });
    const result = JSON.stringify({
      output: {
        data: [
          { headline: "a", current_job: { start: "2026-03" } },
          { headline: "b", current_job: { start: "2023-03" } },
          { headline: "c" },
        ],
      },
    });
    const d = await lane.judge(p, { result, runInput: "", callId: "c1" }, () => {});
    expect(calls).toBe(0);
    expect(d.rows_judged).toBe(3);
    expect(d.calls).toBe(0);
    const tag = tagResult(result, p, d);
    expect("text" in tag && JSON.parse(tag.text)._judge).toMatchObject({
      checks: ["tenure_ok"],
      matched: [0],
      rejected: [1],
      unknown: [2],
    });
  });
  test("a recipe hashes its derive, checks and reject; a call adds checks to a recipe or swaps them", () => {
    const def = {
      judge_fields: ["headline", "current_job.start"],
      questions: { fits: { instructions: "?" } },
      threshold: 0.5,
      return: "matches" as const,
    };
    const withChecks = {
      ...def,
      derive: base.derive,
      checks: { ok: { lte: ["tenure_months", 16] as [string, number] } },
    };
    expect(recipeHash(withChecks)).not.toBe(recipeHash(def));
    expect(recipeHash({ ...def, reject: 0.2 })).not.toBe(recipeHash(def));
    expect(normalize(withChecks).checks).toEqual(withChecks.checks);
    const rails = {
      enabled: true,
      fields: { "*": ["headline", "current_job.start"] },
      budget: {
        max_questions: 6,
        max_rows_per_call: 100,
        max_cost_per_run_usd: 1,
        deadline_ms: 1000,
      },
      sources: { call_id: true, inline: true },
      recipes: { drafts: "own" as const, promoted: {} },
    };
    const j = parseJudgment({ ...withChecks, reject: 0.2 }, rails);
    expect(j.checks).toEqual(withChecks.checks);
    expect(j.reject).toBe(0.2);
    expect(() => parseJudgment({ ...def, reject: 0.9 }, rails)).toThrow("(0, threshold]");
    expect(() => parseJudgment({ ...def, checks: { c: { lte: ["nope", 1] } } }, rails)).toThrow(
      "not in the judged fields",
    );
    // checks alone carry a judgment
    expect(parseJudgment({ ...withChecks, questions: undefined }, rails).questions).toEqual({});
    const store = {
      runId: "r1",
      load: () => ({
        name: "fits",
        purpose: "p",
        hash: recipeHash(withChecks),
        status: "promoted" as const,
        author_run: "r0",
        definition: withChecks,
      }),
      save: () => {
        throw new Error("no");
      },
      list: () => [],
    };
    const added = parsePerCallJudgment(
      { recipe: "fits", checks: { sf: { in: ["headline", ["SDR"]] } } },
      rails,
      "search",
      store as never,
    );
    expect(Object.keys(added.checks ?? {})).toEqual(["ok", "sf"]);
    expect(added.recipe?.adapted).toBe(true);
    expect(() =>
      parsePerCallJudgment(
        { recipe: "fits", checks: { ok: { exists: "headline" } } },
        rails,
        "search",
        store as never,
      ),
    ).toThrow("already in the recipe");
    const swapped = parsePerCallJudgment(
      { recipe: "fits", replace: true, checks: { sf: { in: ["headline", ["SDR"]] } } },
      rails,
      "search",
      store as never,
    );
    expect(Object.keys(swapped.checks ?? {})).toEqual(["sf"]);
  });
});

describe("checks decide without the provider", () => {
  test("a failed provider, a scoreless reply and a cooldown still let the checks reject or accept; combine works in a file policy", async () => {
    const result = JSON.stringify({
      output: {
        data: [
          { headline: "a", current_job: { start: "2026-03" } },
          { headline: "b", current_job: { start: "2023-03" } },
        ],
      },
    });
    const p = policy();
    const down = new JudgeLane({
      policies: [],
      provider: fakeProvider(async () => ({
        ok: false,
        error: "x",
        class: "transient",
        latencyMs: 1,
      })),
      now: () => NOW,
    });
    const d = await down.judge(p, { result, runInput: "", callId: "c" }, () => {});
    expect(d.rows_judged).toBe(2);
    const t = tagResult(result, p, d);
    // the question is unknown for both rows; the tenure check decides what it can
    expect("text" in t && JSON.parse(t.text)._judge).toMatchObject({
      matched: [],
      rejected: [1],
      unknown: [0],
    });
    const silent = new JudgeLane({
      policies: [],
      provider: fakeProvider(async () => ({
        ok: true,
        scores: {},
        inputTokens: 1,
        costUsd: 0,
        model: "m",
        latencyMs: 1,
      })),
      now: () => NOW,
    });
    const d2 = await silent.judge(p, { result, runInput: "", callId: "c" }, () => {});
    expect(d2.rows_judged).toBe(2);
    const any = { ...p, combine: { any: ["fits", "tenure_ok"] } };
    const t2 = tagResult(result, any, d2);
    expect("text" in t2 && JSON.parse(t2.text)._judge).toMatchObject({
      matched: [0],
      rejected: [],
      unknown: [1],
    });
    const parsed = parseJudgeFile(
      JSON.stringify({
        version: 1,
        policies: {
          p: {
            on: "tool.result",
            tool: "search",
            rows: "output.data",
            row_fields: ["headline", "current_job.start"],
            ask: { literal: "x" },
            questions: { fits: { instructions: "?" } },
            derive: { tenure_months: { months_between: ["current_job.start", "now"] } },
            checks: { ok: { lte: ["tenure_months", 16] } },
            combine: { any: ["fits", "ok"] },
            threshold: { fits: 0.5 },
            mode: "tag",
          },
        },
      }),
    ).policies[0];
    expect(parsed?.combine).toEqual({ any: ["fits", "ok"] });
  });
  test("one clock: the tenure the judge was shown is the tenure the verdict uses", async () => {
    const jan = Date.UTC(2026, 0, 15);
    let shown: unknown;
    const lane = new JudgeLane({
      policies: [],
      provider: fakeProvider(async (b) => {
        shown = b.rows[0]?.tenure_months;
        return {
          ok: true,
          scores: { fits__0: 0.9 },
          inputTokens: 1,
          costUsd: 0,
          model: "m",
          latencyMs: 1,
        };
      }),
      now: () => jan,
    });
    const p = policy({ checks: { tenure_ok: { lte: ["tenure_months", 1] } } });
    const result = JSON.stringify({
      output: { data: [{ headline: "a", current_job: { start: "2026-01" } }] },
    });
    const d = await lane.judge(p, { result, runInput: "", callId: "c" }, () => {});
    expect(shown).toBe(0);
    expect(d.now).toBe(jan);
    const t = tagResult(result, p, d);
    expect("text" in t && JSON.parse(t.text)._judge.matched).toEqual([0]); // September's clock would reject
  });
});

describe("codex round 49", () => {
  const th = () => 0.5;
  test("a failed derive never reads a same-named row field, through the classifier", () => {
    const p = policy({ questions: {}, threshold: undefined });
    const bad = { headline: "x", current_job: { start: "bad" }, tenure_months: 3, location: "SF" };
    expect(classifyRow(bad, {}, p, ["tenure_ok"], "all", th, th, NOW).verdict).toBe("unknown");
    const good = { ...bad, current_job: { start: "2026-06" } };
    expect(classifyRow(good, {}, p, ["tenure_ok"], "all", th, th, NOW).verdict).toBe("match");
  });
  test("a file combine may name only thresholded questions and checks", () => {
    const f = (combine: unknown) =>
      parseJudgeFile(
        JSON.stringify({
          version: 1,
          policies: {
            p: {
              on: "tool.result",
              tool: "s",
              rows: "r",
              row_fields: ["a"],
              ask: { literal: "x" },
              questions: { q1: { instructions: "?" }, q2: { instructions: "?" } },
              checks: { c: { exists: "a" } },
              threshold: { q1: 0.5 },
              combine,
              mode: "tag",
            },
          },
        }),
      );
    expect(() => f({ any: ["q2", "c"] })).toThrow("needs a threshold");
    expect(f({ any: ["q1", "c"] }).policies[0]?.combine).toEqual({ any: ["q1", "c"] });
  });
  test("malformed timestamps and offsets are not dates", () => {
    const d = parseDerive({ t: { months_between: ["start", "now"] } });
    expect(deriveRow({ start: "2026-01-05T99:99:99+99:99" }, d, NOW)).toEqual({});
    expect(deriveRow({ start: "2026-01-05T12:34:60Z" }, d, NOW)).toEqual({});
    const span = parseDerive({ m: { months_between: ["a", "b"] } });
    expect(deriveRow({ a: "2026-09-30", b: "2026-09-01" }, span, NOW)).toEqual({}); // reversed inside a month
    expect(deriveRow({ a: "2026-09-01", b: "2026-09-30" }, span, NOW)).toEqual({ m: 0 });
    expect(deriveRow({ start: "2026-01-05T23:59:59+14:00" }, d, NOW)).toEqual({ t: 8 });
  });
  test("a missing ask still lets the checks decide; the required schema advertises derive and checks", async () => {
    const lane = new JudgeLane({
      policies: [],
      provider: fakeProvider(async () => {
        throw new Error("never called");
      }),
      now: () => NOW,
    });
    const p = policy({ ask: { from: "run.input", after: "ASK:" } });
    const result = JSON.stringify({
      output: { data: [{ headline: "a", current_job: { start: "2023-01" } }] },
    });
    const d = await lane.judge(p, { result, runInput: "no marker here", callId: "c" }, () => {});
    expect(d.skipped).toBe("no_ask");
    expect(d.rows_judged).toBe(1);
    const t = tagResult(result, p, d);
    expect("text" in t && JSON.parse(t.text)._judge.rejected).toEqual([0]);
    const { withRequiredJudge } = await import("../src/judge");
    const def = withRequiredJudge(
      {
        name: "search",
        description: "d",
        parameters: { type: "object", properties: { operation: { type: "string" } } },
        idempotent: true,
        execute: async () => "",
      },
      {
        ...policy({ mode: "filter" }),
        require: { when: { arg: "operation", matches: ["people"] }, arg: "judge", default: "fits" },
      },
    );
    const props = (
      def.parameters as {
        properties: Record<string, { properties: Record<string, unknown>; description: string }>;
      }
    ).properties;
    expect(Object.keys(props.judge?.properties ?? {})).toEqual(
      expect.arrayContaining(["derive", "checks", "reject", "replace", "combine"]),
    );
    expect(props.judge?.description).toContain('replaced in place by {"_removed":"judge"}');
  });
});
