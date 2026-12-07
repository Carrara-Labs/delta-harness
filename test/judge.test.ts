// SPDX-License-Identifier: Apache-2.0
// The judge lane, slice 1 (shadow). Three layers: the policy file validator (shared by boot and
// `bundle apply`), the pure request/answer plumbing, and the run-loop integration through a fake
// client — where the load-bearing assertions are "byte-identical result", "the tool outcome is
// durable before the judge runs", "the key and the unprojected fields never leave the box", and
// "nothing the lane does can delay a turn past its deadline".

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyBundle } from "../src/bundle";
import { loadConfig } from "../src/config";
import { openDb } from "../src/db";
import { Events } from "../src/events";
import { Exporter } from "../src/exporter";
import {
  buildRequest,
  type Decision,
  filterResult,
  getPath,
  JudgeLane,
  type JudgePolicy,
  parseJudgeFile,
  projectRow,
  qid,
  REMOVED_ROW,
  resolveAsk,
  resolveRows,
  tagResult,
} from "../src/judge";
import {
  CHAT_JUDGE_SYSTEM,
  chatProvider,
  errorCodeOf,
  type JudgeResult,
  noulOf,
  parseScores,
  typesafeProvider,
} from "../src/judge-providers";
import { Queue } from "../src/queue";
import { registerSecretValue, resetSecretRegistry } from "../src/scrub";
import type { ToolDef } from "../src/tools";
import { fakeProvider } from "./_judge-fakes";
import { makeDeps, textResult, toolCallResult } from "./helpers";

const POLICY = {
  version: 1,
  policies: {
    rows: {
      on: "tool.result",
      tool: "search",
      rows: "output.data",
      row_fields: ["headline", "location", "roles"],
      ask: { from: "run.input", after: "QUESTION:", until: "\n\n" },
      questions: {
        fits: {
          instructions: "Does `row` fit `ask`?",
          criteria: { true: "fits", false: "does not" },
        },
      },
      threshold: { fits: 0.3 },
      batch: 2,
    },
  },
};
const raw = (p: unknown = POLICY) => JSON.stringify(p);
const withRows = (over: Record<string, unknown>) =>
  raw({ ...POLICY, policies: { rows: { ...POLICY.policies.rows, ...over } } });

describe("judge.json validation", () => {
  test("absent/empty → no policies; a valid file parses with defaults", () => {
    expect(parseJudgeFile(undefined).policies).toEqual([]);
    expect(parseJudgeFile("  ").policies).toEqual([]);
    const [p] = parseJudgeFile(raw()).policies;
    expect(p?.name).toBe("rows");
    expect(p?.mode).toBe("shadow");
    expect(p?.batch).toBe(2);
    expect(p?.max_rows).toBe(200);
  });

  const bad = (mutate: (p: Record<string, unknown>) => void, msg: string) => {
    const p = JSON.parse(raw()) as { policies: { rows: Record<string, unknown> } };
    mutate(p.policies.rows);
    expect(() => parseJudgeFile(JSON.stringify(p))).toThrow(msg);
  };

  test("every malformed field is refused with the field named", () => {
    expect(() => parseJudgeFile("{nope")).toThrow("not valid JSON");
    expect(() => parseJudgeFile("[]")).toThrow("must be a JSON object");
    expect(() => parseJudgeFile('{"version":2,"policies":{}}')).toThrow("version must be 1");
    bad((p) => {
      p.on = "loop";
    }, "reserved for a later slice");
    bad((p) => {
      p.tool = "aperture__*";
    }, "exact tool name");
    bad((p) => {
      p.rows = "__proto__.x";
    }, "dot path");
    bad((p) => {
      p.row_fields = [];
    }, "non-empty array");
    bad((p) => {
      p.row_fields = ["a.constructor"];
    }, "non-empty array of dot paths");
    bad((p) => {
      p.ask = { from: "history" };
    }, 'ask.from must be "run.input"');
    bad((p) => {
      p.ask = { from: "run.input" };
    }, "ask.after is required"); // never the whole input
    bad((p) => {
      p.questions = {};
    }, "non-empty object");
    bad((p) => {
      p.questions = { constructor: { instructions: "x" } };
    }, "must be an identifier");
    bad((p) => {
      p.questions = { fits: { type: "choice", instructions: "x", criteria: {} } };
    }, "only type noul");
    bad((p) => {
      p.mode = "drop";
    }, "mode must be shadow");
    bad((p) => {
      p.threshold = { nope: 0.5 };
    }, "unknown question");
    bad((p) => {
      p.threshold = { fits: 1 };
    }, "in (0,1)");
    bad((p) => {
      p.batch = 21;
    }, "1..20");
    bad((p) => {
      p.max_rows = 0;
    }, "1..500");
    bad((p) => {
      p.extra = 1;
    }, 'unknown key "extra"');
  });

  test("an empty threshold is absent, never 'every question' (which would filter everything)", () => {
    const [p] = parseJudgeFile(withRows({ threshold: {} })).policies;
    expect(p?.threshold).toBeUndefined();
  });

  test("two policies on one tool are refused (no overlapping judgments)", () => {
    const p = JSON.parse(raw());
    p.policies.dup = { ...p.policies.rows };
    expect(() => parseJudgeFile(JSON.stringify(p))).toThrow('tool "search" already has a policy');
  });
});

describe("state assembly", () => {
  test("resolveRows: first path that holds rows wins; columnar tiers are zipped by their header", () => {
    const [p] = parseJudgeFile(
      withRows({ rows: ["output.data", "output.results.people"] }),
    ).policies;
    if (!p) throw new Error("policy");
    expect(p.rows).toEqual(["output.data", "output.results.people"]);
    const nlp = { output: { results: { people: [{ headline: "a" }], companies: [] } } };
    expect(resolveRows(nlp, p)).toEqual([{ headline: "a" }]);
    const compact = {
      output: {
        data_columns: ["id", "name", "title", "company", "__proto__"],
        data: [
          ["p1", "Ann", "PM", "Acme", "x"],
          ["p2", "Bob", "Eng", "Beta"],
        ],
      },
    };
    expect(resolveRows(compact, p)).toEqual([
      { id: "p1", name: "Ann", title: "PM", company: "Acme" },
      { id: "p2", name: "Bob", title: "Eng", company: "Beta" },
    ]);
    expect(resolveRows({ output: { data: [["p1"]] } }, p)).toBeUndefined(); // arrays, no header
    expect(resolveRows({ output: { data: [1, 2] } }, p)).toBeUndefined();
    const custom = parseJudgeFile(withRows({ rows: "rows", columns: "header" })).policies[0];
    if (!custom) throw new Error("policy");
    expect(resolveRows({ header: ["a"], rows: [[1]] }, custom)).toEqual([{ a: 1 }]);
    expect(() => parseJudgeFile(withRows({ rows: ["ok", "__proto__.x"] }))).toThrow("rows must be");
    expect(() => parseJudgeFile(withRows({ columns: "a.constructor" }))).toThrow("columns must be");
  });

  test("resolveRows: a match list per row is unwrapped only when the result declares bulk; shape alone never unwraps", () => {
    const p = { rows: ["data"], columns: undefined, bulk: "_bulk" };
    // slim bulk: one object per match list; an empty list and a two-match list abstain in place
    expect(
      resolveRows({ _bulk: true, data: [[{ a: 1 }], [], [{ a: 2 }, { a: 3 }], [{ a: 4 }]] }, p),
    ).toEqual([{ a: 1 }, {}, {}, { a: 4 }]);
    // compact bulk: one tuple per match list, zipped by the header
    expect(
      resolveRows(
        { _bulk: "yes", data: [[["x", "T"]], [], ["y", "U"]], data_columns: ["id", "title"] },
        p,
      ),
    ).toEqual([{ id: "x", title: "T" }, {}, {}]);
    // undeclared: a one-column tuple whose value is an array is evidence, not a wrapper (codex)
    const plain = { rows: ["data"], columns: undefined };
    expect(resolveRows({ data: [[["PM", "Eng"]]], data_columns: ["roles"] }, plain)).toEqual([
      { roles: ["PM", "Eng"] },
    ]);
    expect(resolveRows({ data: [[{ headline: "PM" }]], data_columns: ["profile"] }, plain)).toEqual(
      [{ profile: { headline: "PM" } }],
    );
    // undeclared object rows wrapped in lists are not rows at all
    expect(resolveRows({ data: [[{ a: 1 }]] }, plain)).toBeUndefined();
    // declared but the flag is absent on this result: nothing is unwrapped
    expect(resolveRows({ data: [[1, 2]], data_columns: ["a", "b"] }, p)).toEqual([{ a: 1, b: 2 }]);
  });

  test("tagResult splices the verdict into the head of the original bytes, indices only; refuses what it cannot tag losslessly", () => {
    const policy = { ...policy1(), mode: "tag" as const };
    const d = {
      ...decisionStub(policy),
      rows_in: 4,
      rows_judged: 3,
      row_scores: [
        [0, { fits: 0.9 }],
        [1, { fits: 0.2 }],
        [3, { fits: 0.5 }],
      ] as [number, Record<string, number>][],
    };
    const awkward =
      ' {"output": {"data": [{"a":1e2,"b":"\\u00e9"},{"9":1}], "next": 12345678901234567890}} ';
    const o = tagResult(awkward, policy, d);
    expect("text" in o).toBe(true);
    expect("text" in o && o.counts).toEqual({ matched: 0, rejected: 0, unknown: 4 });
    const out = "text" in o ? o.text : undefined;
    // the original bytes survive verbatim after the spliced block
    const cut = out!.indexOf(",");
    expect(out!.startsWith(' {"_judge":')).toBe(true);
    expect(out!.slice(out!.indexOf('"output"'))).toBe(awkward.slice(awkward.indexOf('"output"')));
    const parsed = JSON.parse(out!);
    // these rows carry none of the judged fields: every scored row is unknown, never a no
    expect(parsed._judge.matched).toEqual([]);
    expect(parsed._judge.rejected).toEqual([]);
    expect(parsed._judge.unknown).toEqual([0, 1, 2, 3]);
    const withFields =
      '{"output":{"data":[{"headline":"a"},{"headline":"b"},{"headline":"c"},{"location":"d"}]}}';
    const pf = JSON.parse((tagResult(withFields, policy, d) as { text: string }).text)._judge;
    expect(pf.matched).toEqual([0, 3]);
    expect(pf.rejected).toEqual([1]);
    expect(pf.unknown).toEqual([2]);
    expect(parsed._judge.threshold).toEqual({ fits: 0.3 });
    expect(parsed.output.next).toBe(12345678901234567000); // the number itself untouched in the text
    expect(out!).toContain("12345678901234567890");
    expect(cut).toBeGreaterThan(0);
    // empty object, array, already tagged, not JSON, nothing judged
    const emptyTag = tagResult("{}", policy, d);
    expect("text" in emptyTag && JSON.parse(emptyTag.text)._judge.rows).toBe(4);
    expect(tagResult("[1,2]", policy, d)).toEqual({ reason: "shape" });
    expect(tagResult('{"_judge":1,"x":2}', policy, d)).toEqual({ reason: "shape" });
    expect(tagResult("{not json", policy, d)).toEqual({ reason: "shape" });
    expect(tagResult('{"x":1}', policy, { ...d, rows_judged: 0 })).toEqual({ reason: "nothing" });
    // full precision at the edge, and the shadow rule across several thresholds
    const edge = {
      ...d,
      rows_in: 3,
      rows_judged: 3,
      row_scores: [
        [0, { fits: 0.2996 }],
        [1, { fits: 0.3 }],
        [2, { fits: 0.31 }],
      ] as [number, Record<string, number>][],
    };
    expect(
      JSON.parse(
        (
          tagResult(
            '{"output":{"data":[{"headline":"a"},{"headline":"b"},{"headline":"c"}]}}',
            policy,
            edge,
          ) as { text: string }
        ).text,
      )._judge,
    ).toMatchObject({
      matched: [1, 2],
      rejected: [0],
      unknown: [],
    });
    const two = {
      ...policy,
      threshold: { fits: 0.3, senior: 0.5 },
      questions: { ...policy.questions, senior: { instructions: "Is `row` senior?" } },
    };
    const multi = {
      ...edge,
      row_scores: [
        [0, { fits: 0.1, senior: 0.1 }],
        [1, { fits: 0.1, senior: 0.9 }],
        [2, { fits: 0.9, senior: 0.9 }],
      ] as [number, Record<string, number>][],
    };
    const b = JSON.parse(
      (
        tagResult(
          '{"output":{"data":[{"headline":"a"},{"headline":"b"},{"headline":"c"}]}}',
          two,
          multi,
        ) as { text: string }
      ).text,
    )._judge;
    expect(b.rejected).toEqual([0, 1]); // `all`: one decided no rejects
    expect(b.matched).toEqual([2]);
    // evidence: a row that carries none of the judged fields is unknown even with a score
    const thin = '{"output":{"data":[{"headline":"PM"},{"other":1}]}}';
    const ev = {
      ...edge,
      rows_in: 2,
      rows_judged: 2,
      row_scores: [
        [0, { fits: 0.9 }],
        [1, { fits: 0.9 }],
      ] as [number, Record<string, number>][],
    };
    const eb = JSON.parse((tagResult(thin, policy, ev) as { text: string }).text)._judge;
    expect(eb.matched).toEqual([0]);
    expect(eb.unknown).toEqual([1]);
    // an unnamed question over a row whose judged field was CLIPPED or cap-dropped is unknown
    // (the lost part may hold the evidence); a field this tier never carries is not lost
    // clipped: 40 short items cut to the 20 the projection keeps (the row still fits)
    const many = Array.from({ length: 40 }, (_, i) => `role ${i}`);
    const clippedRows = `{"output":{"data":[{"headline":"PM","roles":${JSON.stringify(many)}},{"headline":"PM"}]}}`;
    const cb = JSON.parse((tagResult(clippedRows, policy, ev) as { text: string }).text)._judge;
    expect(cb.unknown).toEqual([0]);
    expect(cb.matched).toEqual([1]);
    // dropped whole by the row cap (a field that still overflows once bounded): lost evidence,
    // the row stays unknown for an unnamed question, never decided on what survived
    const oversize = Array.from({ length: 20 }, () => "y".repeat(300)).concat(["z".repeat(6_000)]);
    const droppedRows = `{"output":{"data":[{"headline":"PM","roles":${JSON.stringify(oversize)},"education":${JSON.stringify(Array.from({ length: 20 }, () => "e".repeat(300)))}},{"headline":"PM"}]}}`;
    const db = JSON.parse((tagResult(droppedRows, policy, ev) as { text: string }).text)._judge;
    expect(db.unknown).toEqual([0]);
    expect(db.matched).toEqual([1]);
    // the block must survive a cap whole: too many rows for the bound, nothing is tagged
    const big = {
      ...d,
      rows_in: 5000,
      rows_judged: 1,
      row_scores: [[0, { fits: 0.9 }]] as [number, Record<string, number>][],
    };
    expect(tagResult('{"x":1}', policy, big)).toEqual({ reason: "cap" });
    expect("text" in tagResult('{"x":1}', policy, big, 100_000)).toBe(true);
    // leading whitespace counts toward the head the cap keeps
    const small = {
      ...d,
      rows_in: 1,
      rows_judged: 1,
      row_scores: [[0, { fits: 0.9 }]] as [number, Record<string, number>][],
    };
    const padded = `${" ".repeat(900)}{"x":1}`;
    expect(tagResult(padded, policy, small, 1000)).toEqual({ reason: "cap" });
    expect("text" in tagResult(padded, policy, small, 2000)).toBe(true);
    // a page sized just under the result cap is never pushed over it by the splice
    const page = `{"data":"${"x".repeat(1_000)}"}`;
    expect(tagResult(page, policy, small, 8_000, 1_100)).toEqual({ reason: "cap" });
    expect("text" in tagResult(page, policy, small, 8_000, 2_000)).toBe(true);
  });

  test("getPath walks own properties and indices only", () => {
    const o = { output: { data: [{ a: 1 }, { a: 2 }] } };
    expect(getPath(o, "output.data[1].a")).toBe(2);
    expect(getPath(o, "output.nope")).toBeUndefined();
    expect(getPath(o, "output.data[5]")).toBeUndefined();
    expect(getPath({}, "toString")).toBeUndefined(); // inherited, not own
  });

  test("projectRow keeps only the allowlist, bounds every value, never a nested object unbounded", () => {
    const row = {
      headline: "x".repeat(5_000),
      location: "Paris",
      roles: Array.from({ length: 30 }, (_, i) => `role ${i} ${"y".repeat(80)}`),
      email: "leak@example.com",
      nested: { deep: { secret: "s" } },
    };
    const p = projectRow(row, ["headline", "location", "roles", "nested"]);
    expect(p.email).toBeUndefined();
    expect((p.headline as string).length).toBeLessThanOrEqual(1_001);
    expect((p.roles as string[]).length).toBe(20);
    expect((p.roles as string[])[0]?.length).toBeLessThanOrEqual(301);
    expect(typeof p.nested).toBe("string"); // clipped JSON, never a live object
    expect(JSON.stringify(p).length).toBeLessThanOrEqual(4_100);
    // thirteen 1,000-char strings (each at the string cap) overflow the 12,000-char row cap
    const keys = "abcdefghijklm".split("");
    const big = projectRow(Object.fromEntries(keys.map((k) => [k, k.repeat(3_000)])), keys);
    expect(big.k).toBeDefined();
    expect(big.m).toBeUndefined(); // over the row cap: the field is dropped whole, and flagged
    expect(big._truncated).toBe(true);
  });

  test("resolveAsk: literal, marker, end marker; marker absent or empty → undefined (abstain)", () => {
    expect(resolveAsk({ literal: "find PMs" }, undefined)).toBe("find PMs");
    const a = { from: "run.input" as const, after: "QUESTION:", until: "\n\n" };
    expect(resolveAsk(a, "Token: abc\nQUESTION: find PMs\n\nRouting: nlp-search")).toBe("find PMs");
    expect(
      resolveAsk({ from: "run.input", after: "QUESTION:" }, "QUESTION: find PMs\n\nmore"),
    ).toBe("find PMs\n\nmore");
    expect(resolveAsk(a, "Token: abc")).toBeUndefined();
    expect(resolveAsk(a, "QUESTION:   \n\nRouting")).toBeUndefined();
    expect(resolveAsk(a, "")).toBeUndefined();
    // linear: a pathological input costs nothing more than its length
    const t0 = performance.now();
    resolveAsk(a, `${"a".repeat(200_000)}QUESTION:${"b".repeat(200_000)}`);
    expect(performance.now() - t0).toBeLessThan(50);
  });

  test("resolveThreadAsk: a follow-up carries the earlier asks of its thread, oldest first, capped by the policy", async () => {
    const { resolveThreadAsk } = await import("../src/judge");
    const a = { from: "run.input" as const, after: "QUESTION:", until: "\n\n", thread: 2 };
    const prior = [
      "QUESTION: Pull GTM candidates from infra sellers\n\nRouting",
      "QUESTION: Narrow to SF or NY\n\nRouting",
      "noise without a marker",
    ];
    const out = resolveThreadAsk(
      a,
      "QUESTION: remove anyone who moved in the last 6 months\n\nRouting",
      prior,
    );
    expect(out).toBe(
      "Earlier in this conversation the user asked, in order:\n1. Narrow to SF or NY\nNow the user asks: remove anyone who moved in the last 6 months\nJudge against the latest ask; earlier asks only add context, and any constraint the latest ask relaxes or widens no longer applies.",
    );
    expect(resolveThreadAsk({ ...a, thread: 0 }, "QUESTION: x", prior)).toBe("x");
    // an earlier card WITHOUT the end marker is skipped, never sent to the end of its text
    const leaky = ["QUESTION: earlier ask tok_abc routing card text"];
    expect(resolveThreadAsk(a, "QUESTION: now\n\nRouting", leaky)).toBe("now");
    // the current ask always survives the combined cap; history is trimmed oldest-first
    const huge = Array.from(
      { length: 4 },
      (_, i) => `QUESTION: ${String(i).repeat(1_900)}\n\nRouting`,
    );
    const capped = resolveThreadAsk(
      { ...a, thread: 4 },
      "QUESTION: the current one\n\nRouting",
      huge,
    );
    expect(capped).toContain("Now the user asks: the current one");
    expect((capped ?? "").length).toBeLessThanOrEqual(6_000);
    expect(capped).not.toContain("1. 0000"); // the oldest went first
    expect(resolveThreadAsk(a, "no marker", prior)).toBeUndefined(); // the current ask is required
    expect(() =>
      parseJudgeFile(withRows({ ask: { from: "run.input", after: "Q:", thread: 9 } })),
    ).toThrow("ask.thread");
    // without an end marker, history never rides: refused at validation, and a no-op if it got through
    expect(() =>
      parseJudgeFile(withRows({ ask: { from: "run.input", after: "Q:", thread: 2 } })),
    ).toThrow("ask.thread needs ask.until");
    expect(() => parseJudgeFile(withRows({ bulk: 7 }))).toThrow("bulk must be a dot path");
    expect(() => parseJudgeFile(withRows({ mode: "drop" }))).toThrow(
      "mode must be shadow, tag or filter",
    );
    expect(() => parseJudgeFile(withRows({ mode: "tag", threshold: undefined }))).toThrow(
      "mode tag needs a threshold",
    );
    expect(parseJudgeFile(withRows({ mode: "tag" })).policies[0]?.mode).toBe("tag");
    expect(() => parseJudgeFile(withRows({ kind: "person" }))).toThrow("kind must be");
    expect(() =>
      parseJudgeFile(withRows({ kind: { path: "payload._rows_kind", is: "a b" } })),
    ).toThrow("kind must be");
    expect(
      resolveThreadAsk({ from: "run.input", after: "QUESTION:", thread: 1 }, "QUESTION: now", [
        "QUESTION: earlier Routing: private card",
      ]),
    ).toBe("now");
  });

  test("buildRequest rewrites `row` per index and scrubs every leaf, the ask included, even a newline-bearing secret", () => {
    resetSecretRegistry();
    registerSecretValue("RUN_TOKEN", "tok_abc123secret");
    registerSecretValue("MULTI", "line1\nline2secret");
    const [policy] = parseJudgeFile(raw()).policies;
    if (!policy) throw new Error("policy");
    const req = buildRequest(policy, "find PMs tok_abc123secret", [
      {
        headline: "PM at X, key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ",
        roles: [{ title: "PM", note: "line1\nline2secret" }],
      },
      { headline: "Eng" },
    ]);
    const s = JSON.stringify(req);
    expect(s).not.toContain("tok_abc123secret");
    expect(s).not.toContain("sk-ant-api03");
    expect(s).not.toContain("line2secret");
    // a secret-shaped leaf right after a newline inside a NESTED object: JSON escaping puts a
    // word character before it, so only a decoded-leaf scrub catches it
    const nested = buildRequest(policy, "x", [
      { roles: [{ note: "\nsk-ant-api03-ABCDEFGHIJKLMNOPQRSTUV0123456789abcdefghijklmnop" }] },
    ]);
    expect(JSON.stringify(nested)).not.toContain("sk-ant-api03");
    // a registered secret straddling the 2,000-char ask clip is scrubbed BEFORE the clip
    registerSecretValue("EDGE", "custom_abcdefghijklm");
    const ask = resolveAsk(
      { from: "run.input", after: "Q:" },
      `Q:${"a".repeat(1_990)}custom_abcdefghijklm tail`,
    );
    expect(ask).not.toContain("custom_abc");
    // the end marker is found on the original text: a scrub that eats the delimiter must not
    // let the routing card through
    const eaten = resolveAsk(
      { from: "run.input", after: "QUESTION:", until: "\n\n" },
      "QUESTION: Find profiles mentioning Bearer\n\nABCDEFGHIJKLMNOPQRSTUV\nRouting: PRIVATE_CARD",
    );
    expect(eaten).toBeUndefined(); // the redaction crossed the marker: abstain, never the card
    // a registered secret that itself contains the end marker: abstain, never a split secret
    registerSecretValue("SPAN", "custom_abcdefghijklm\n\nsecret_tail");
    const span = resolveAsk(
      { from: "run.input", after: "QUESTION:", until: "\n\n" },
      "QUESTION: find PMs custom_abcdefghijklm\n\nsecret_tail\n\nRouting: PRIVATE_CARD",
    );
    expect(span).toBeUndefined();
    // and a secret fully before the marker still resolves normally
    const before = resolveAsk(
      { from: "run.input", after: "QUESTION:", until: "\n\n" },
      "QUESTION: find PMs tok_abc123secret please\n\nRouting: PRIVATE_CARD",
    );
    expect(before).toBe("find PMs [vault:RUN_TOKEN] please");
    // a 3,000-key nested object is bounded, not walked whole
    const wide = Object.fromEntries(
      Array.from({ length: 3_000 }, (_, i) => [`k${i}`, "v".repeat(50)]),
    );
    const t1 = performance.now();
    for (let i = 0; i < 50; i++) buildRequest(policy, "x", [{ roles: [wide, wide, wide] }]);
    expect(performance.now() - t1).toBeLessThan(500);
    expect((req.questions[qid("fits", 1)] as { instructions: string }).instructions).toContain(
      "`rows[1]`",
    );
    expect(Object.keys(req.questions)).toEqual([qid("fits", 0), qid("fits", 1)]);
    resetSecretRegistry();
  });

  test("noulOf accepts only a finite noul in [0,1] under the generated id", () => {
    expect(noulOf({ fits__0: { type: "noul", noul: 0.4 } }, "fits__0")).toBe(0.4);
    expect(noulOf({ fits__0: { type: "noul", noul: 1.4 } }, "fits__0")).toBeUndefined();
    expect(noulOf({ fits__0: { type: "choice", choice: "a" } }, "fits__0")).toBeUndefined();
    expect(noulOf({ fits__0: { type: "noul", noul: "0.4" } }, "fits__0")).toBeUndefined();
    expect(noulOf({}, "fits__0")).toBeUndefined();
  });
});

function hangFetch(): typeof fetch {
  return ((_: string, init: RequestInit) =>
    new Promise((_, rej) =>
      init.signal?.addEventListener("abort", () => rej(new Error("aborted"))),
    )) as never;
}

describe("the typesafe provider", () => {
  const cfg = {
    url: "https://judge.test/v1",
    key: "KEY-XYZ",
    model: "jev-1.13.0",
    timeoutMs: 50,
    pricePerMtok: 1_000_000,
  };
  const batch = { ask: "x", rows: [{ h: 1 }], questions: { a: { instructions: "?" } } };
  const empty = { ask: "", rows: [], questions: {} };
  test("sends state+model+noul questions with the key only in the header; maps answers, usage and cost", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const p = typesafeProvider({
      ...cfg,
      fetch: (async (url: string, init: RequestInit) => {
        seen = { url, init };
        return new Response(
          JSON.stringify({
            model: "jev-1.13.0",
            answers: { a: { type: "noul", noul: 0.9 }, zz: { type: "noul", noul: 0.1 } },
            usage: { input_tokens: 42 },
          }),
        );
      }) as never,
    });
    expect(p.kind).toBe("typesafe");
    expect(p.estimateUsd(300, 1)).toBeCloseTo(100, 6); // 100 tokens at $1M/Mtok
    const r = await p.client(batch);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.inputTokens).toBe(42);
      expect(r.scores).toEqual({ a: 0.9 }); // only requested ids count
      expect(r.costUsd).toBeCloseTo(42, 6);
    }
    expect(seen?.url).toBe(cfg.url);
    // Never a pooled socket: after a suspend its far end can be gone (see 0.2.19).
    expect(seen?.init.keepalive).toBe(false);
    expect((seen?.init.headers as Record<string, string>).Authorization).toBe("Bearer KEY-XYZ");
    const body = JSON.parse(String(seen?.init.body));
    expect(String(seen?.init.body)).not.toContain("KEY-XYZ");
    expect(body.model).toBe("jev-1.13.0");
    expect(body.state).toEqual({ ask: "x", rows: [{ h: 1 }] });
    expect(body.questions.a).toEqual({ type: "noul", instructions: "?" });
  });

  test("a refusal carries the endpoint's error code when it is a plain identifier, and nothing else of the body", async () => {
    const refuse = (body: string) =>
      typesafeProvider({
        ...cfg,
        fetch: (async () => new Response(body, { status: 400 })) as never,
      }).client(batch);
    const coded = await refuse(JSON.stringify({ error: { code: "invalid_state", message: "x" } }));
    expect(coded).toMatchObject({
      ok: false,
      class: "request",
      status: 400,
      code: "invalid_state",
    });
    const flat = await refuse(JSON.stringify({ error: "state_too_large" }));
    expect(flat).toMatchObject({ ok: false, code: "state_too_large" });
    // prose is not a code: it could be an echo of a row
    const prose = await refuse(JSON.stringify({ error: { message: "row 3 says Ada is great" } }));
    expect(prose.ok).toBe(false);
    if (!prose.ok) expect(prose.code).toBeUndefined();
    expect(errorCodeOf("not json")).toBeUndefined();
    expect(errorCodeOf(JSON.stringify({ error: "two words" }))).toBeUndefined();
  });

  test("an echoing or hostile endpoint cannot land the key, a fake model id, or a poisoned usage figure", async () => {
    resetSecretRegistry();
    registerSecretValue("DELTA_JUDGE_KEY", "KEY-XYZ");
    const echo = typesafeProvider({
      ...cfg,
      fetch: (async (_: string, init: RequestInit) =>
        new Response(`bad: ${(init.headers as Record<string, string>).Authorization}`, {
          status: 400,
        })) as never,
    });
    const e = await echo.client(empty);
    expect(e.ok).toBe(false);
    if (!e.ok) expect(e.error).not.toContain("KEY-XYZ");
    const hostile = typesafeProvider({
      ...cfg,
      fetch: (async () =>
        new Response(
          '{"model":"Bearer KEY-XYZ","answers":{},"usage":{"input_tokens":1e309}}',
        )) as never,
    });
    const h = await hostile.client(empty);
    expect(h.ok).toBe(true);
    if (h.ok) {
      expect(h.model).toBe("jev-1.13.0"); // provider text is never the record, only a match flag
      expect(h.modelMatched).toBe(false);
      expect(h.inputTokens).toBe(0); // Infinity is not a count
    }
    const echoId = typesafeProvider({
      ...cfg,
      fetch: (async () => new Response('{"model":"KEY-XYZ","answers":{}}')) as never,
    });
    const ei = await echoId.client(empty);
    if (ei.ok) expect(JSON.stringify(ei)).not.toContain("KEY-XYZ");
    resetSecretRegistry();
  });

  test("timeouts, cancellation, non-2xx and non-JSON come back as classified failures, never throws", async () => {
    const hang = typesafeProvider({ ...cfg, fetch: hangFetch() });
    const t = await hang.client(empty);
    expect(t.ok).toBe(false);
    if (!t.ok) expect(t.class).toBe("timeout");
    const ac = new AbortController();
    const p = typesafeProvider({ ...cfg, timeoutMs: 10_000, fetch: hangFetch() }).client(
      empty,
      ac.signal,
    );
    ac.abort();
    const c = await p;
    if (!c.ok) expect(c.class).toBe("timeout"); // the run's cancellation reaches the request
    const r429 = typesafeProvider({
      ...cfg,
      fetch: (async () => new Response("slow down", { status: 429 })) as never,
    });
    const q = await r429.client(empty);
    if (!q.ok) expect(q.class).toBe("transient"); // 429 is retriable in the shared taxonomy
    const junk = typesafeProvider({
      ...cfg,
      fetch: (async () => new Response("<html>")) as never,
    });
    const j = await junk.client(empty);
    if (!j.ok) expect(j.class).toBe("request");
  });
});

describe("the chat provider", () => {
  const batch = {
    ask: "x",
    rows: [{ h: "a" }, { h: "b" }],
    questions: { fits__0: { instructions: "?" }, fits__1: { instructions: "?" } },
  };
  const replyRes = (content: string, model = "anthropic/claude-haiku-4.5") => ({
    ok: true as const,
    model,
    message: { role: "assistant" as const, content },
    finishReason: "stop",
    usage: { input: 500, output: 20, cacheRead: 0, cacheWrite: 0, total: 520, costUsd: 0.001 },
    latencyMs: 3,
  });
  test("asks for one JSON object, only requested ids with a number in [0,1] count, null and junk abstain", async () => {
    let seen: { messages: { role: string; content: unknown }[]; maxTokens?: number } | undefined;
    const p = chatProvider({
      model: "anthropic/claude-haiku-4.5",
      providers: [],
      timeoutMs: 1000,
      chat: (async (_: unknown, req: typeof seen) => {
        seen = req;
        return replyRes('```json\n{"fits__0": 0.9, "fits__1": null, "zz": 0.2, "extra": "x"}\n```');
      }) as never,
    });
    expect(p.kind).toBe("chat");
    const r = await p.client(batch);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.scores).toEqual({ fits__0: 0.9 });
      expect(r.costUsd).toBe(0.001);
      expect(r.inputTokens).toBe(500);
      expect(r.modelMatched).toBeUndefined(); // the wire echoes the requested slug: no claim
    }
    expect(seen?.messages[0]?.content).toBe(CHAT_JUDGE_SYSTEM);
    expect(JSON.parse(String(seen?.messages[1]?.content))).toEqual(batch);
    expect(seen?.maxTokens).toBe(32 + 16 * 2);
    expect(parseScores("no json here", ["a"])).toEqual({});
    expect(parseScores('Here: {"a": 0.2}', ["a"])).toEqual({}); // prose around it is not an object
    expect(parseScores('[{"a": 0}]', ["a"])).toEqual({}); // nor is an array
    expect(parseScores('{"a": 1.5, "b": "0.4", "c": 0}', ["a", "b", "c"])).toEqual({ c: 0 });
    expect(p.estimateUsd(3000, 2)).toBeGreaterThan(0); // priced through the harness table
    expect(() => chatProvider({ model: "nobody/unpriced-9", providers: [], timeoutMs: 1 })).toThrow(
      "no price",
    );
  });
  test("a failed or malformed reply abstains the batch as a classified failure; the model name is the record", async () => {
    const down = chatProvider({
      model: "anthropic/claude-haiku-4.5",
      providers: [],
      timeoutMs: 1000,
      chat: (async () => ({ ok: false, model: "m", error: "boom", status: 503 })) as never,
    });
    const d = await down.client(batch);
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.class).toBe("transient");
    const junk = chatProvider({
      model: "anthropic/claude-haiku-4.5",
      providers: [],
      timeoutMs: 1000,
      chat: (async () => replyRes("nope", "other")) as never,
    });
    const j = await junk.client(batch);
    expect(j.ok).toBe(true);
    if (j.ok) {
      expect(j.scores).toEqual({}); // billed, no answers: the lane abstains and still charges
      expect(j.costUsd).toBe(0.001);
      expect(j.model).toBe("anthropic/claude-haiku-4.5");
    }
  });
});

/** A fake judge that answers every noul with a value keyed on the row's headline. */
function fakeClient(
  score: (row: Record<string, unknown>) => number,
  opts: { fail?: (n: number) => boolean; delayMs?: number } = {},
) {
  const calls: {
    state: { ask: string; rows: Record<string, unknown>[] };
    questions: Record<string, unknown>;
  }[] = [];
  let inFlight = 0;
  let peak = 0;
  const client = async (
    batch: { ask: string; rows: Record<string, unknown>[]; questions: Record<string, unknown> },
    signal?: AbortSignal,
  ): Promise<JudgeResult> => {
    const s = batch;
    calls.push({ state: { ask: s.ask, rows: s.rows }, questions: batch.questions });
    inFlight++;
    peak = Math.max(peak, inFlight);
    try {
      if (opts.delayMs) {
        const aborted = await new Promise<boolean>((resolve) => {
          const t = setTimeout(() => resolve(false), opts.delayMs);
          signal?.addEventListener("abort", () => {
            clearTimeout(t);
            resolve(true);
          });
        });
        if (aborted) return { ok: false, error: "aborted", class: "timeout", latencyMs: 1 };
      }
      if (opts.fail?.(calls.length))
        return { ok: false, error: "boom", class: "transient", status: 500, latencyMs: 1 };
      const scores: Record<string, number> = {};
      for (let j = 0; j < s.rows.length; j++) scores[qid("fits", j)] = score(s.rows[j] ?? {});
      return {
        ok: true,
        scores,
        inputTokens: 100,
        costUsd: 0,
        model: "jev-1.13.0",
        modelMatched: true,
        latencyMs: 1,
      };
    } finally {
      inFlight--;
    }
  };
  return { client, calls, peak: () => peak };
}

const policy1 = () => {
  const [p] = parseJudgeFile(raw()).policies;
  if (!p) throw new Error("policy");
  return p;
};
const result = (rows: unknown[]) => JSON.stringify({ output: { data: rows, next: 2 } });
const decisionStub = (p: JudgePolicy): Decision => ({
  policy: p.name,
  mode: p.mode,
  tool: p.tool,
  call_id: "c",
  rows_in: 0,
  rows_judged: 0,
  rows_abstained: 0,
  rows_empty: 0,
  rows_capped: 0,
  rows_would_filter: 0,
  scores: [],
  row_scores: [],
  calls: 0,
  cost_usd: 0,
  charged_usd: 0,
  input_tokens: 0,
  latency_ms: 0,
  model: "m",
  now: 0,
});
const rowsN = (n: number) => Array.from({ length: n }, (_, i) => ({ headline: `h${i}` }));

describe("JudgeLane.judge (shadow)", () => {
  test("scores rows in batches, counts would-filter against the threshold, never touches the result", async () => {
    const { client, calls } = fakeClient((r) => (String(r.headline).includes("PM") ? 0.9 : 0.1));
    const policy = policy1();
    const lane = new JudgeLane({ policies: [policy], provider: fakeProvider(client, 0.042, "m") });
    const rows = [
      { headline: "PM" },
      { headline: "Eng" },
      { headline: "PM lead" },
      { headline: "Sales" },
      { headline: "PM" },
    ];
    const events: unknown[] = [];
    const d = await lane.judge(
      policy,
      { result: result(rows), runInput: "QUESTION: find PMs", callId: "c1" },
      (a) => events.push(a),
    );
    expect(d.rows_in).toBe(5);
    expect(d.rows_judged).toBe(5);
    expect(d.rows_would_filter).toBe(2);
    expect(d.calls).toBe(3); // batch 2
    expect(d.scores.map((s) => s[1])).toEqual([0.9, 0.1, 0.9, 0.1, 0.9]);
    expect(d.p50).toBe(0.9);
    expect(d.cost_usd).toBeCloseTo((300 * 0.042) / 1e6, 12);
    expect(events).toHaveLength(3);
    expect(calls[0]?.state.ask).toBe("find PMs");
  });

  test("a row on which no field resolves is never sent: it abstains as empty, indices hold, an all-empty page is skipped", async () => {
    const { client, calls } = fakeClient((r) => (String(r.headline).includes("PM") ? 0.9 : 0.1));
    const policy = policy1();
    const lane = new JudgeLane({ policies: [policy], provider: fakeProvider(client, 0.042, "m") });
    const rows = [{ headline: "PM" }, {}, { other: 1 }, { headline: "Eng" }, { headline: "PM" }];
    const d = await lane.judge(
      policy,
      { result: result(rows), runInput: "QUESTION: q", callId: "c1" },
      () => {},
    );
    expect(d.rows_in).toBe(5);
    expect(d.rows_empty).toBe(2);
    expect(d.rows_abstained).toBe(2);
    expect(d.rows_judged).toBe(3);
    expect(d.skipped).toBeUndefined();
    expect(d.scores).toEqual([
      [0, 0.9],
      [3, 0.1],
      [4, 0.9],
    ]);
    expect(calls.flatMap((c) => c.state.rows)).toHaveLength(3);
    const e = await lane.judge(
      policy,
      { result: result([{}, { x: 1 }]), runInput: "QUESTION: q", callId: "c2" },
      () => {},
    );
    expect(e.skipped).toBe("empty");
    expect(e.rows_empty).toBe(2);
    expect(e.calls).toBe(0);
    expect(calls.flatMap((c) => c.state.rows)).toHaveLength(3);
  });

  test("a result declaring another row kind, or none, is skipped (kind) with its rows abstained, never sent", async () => {
    const { client, calls } = fakeClient(() => 0.9);
    const policy = { ...policy1(), kind: { path: "_rows_kind", is: "person" } };
    const lane = new JudgeLane({ policies: [policy], provider: fakeProvider(client, 0.042, "m") });
    const company = JSON.stringify({
      _rows_kind: "company",
      output: { data: [{ headline: "Acme" }, { headline: "Beta" }] },
    });
    const d = await lane.judge(
      policy,
      { result: company, runInput: "QUESTION: q", callId: "c1" },
      () => {},
    );
    expect(d.skipped).toBe("kind");
    expect(d.rows_in).toBe(2);
    expect(d.rows_judged).toBe(0);
    expect(calls).toHaveLength(0);
    expect(d.rows_abstained).toBe(2);
    // undeclared: once the policy names a kind, a missing declaration is a skip too
    const plain = await lane.judge(
      policy,
      { result: result([{ headline: "PM" }]), runInput: "QUESTION: q", callId: "c2" },
      () => {},
    );
    expect(plain.skipped).toBe("kind");
    expect(plain.rows_abstained).toBe(1);
    // a row-less page (a count stage) declares nothing and stays "shape", not "kind"
    const count = JSON.stringify({ output: { total: 12 } });
    expect(
      (await lane.judge(policy, { result: count, runInput: "QUESTION: q", callId: "c5" }, () => {}))
        .skipped,
    ).toBe("shape");
    const person = JSON.stringify({ _rows_kind: "person", output: { data: [{ headline: "PM" }] } });
    expect(
      (
        await lane.judge(
          policy,
          { result: person, runInput: "QUESTION: q", callId: "c4" },
          () => {},
        )
      ).rows_judged,
    ).toBe(1);
    const mixed = JSON.stringify({ _rows_kind: "mixed", output: { data: [{ headline: "PM" }] } });
    expect(
      (await lane.judge(policy, { result: mixed, runInput: "QUESTION: q", callId: "c3" }, () => {}))
        .skipped,
    ).toBe("kind");
  });

  test("a failed batch abstains for its rows only; no ask / bad shape / non-JSON skip cleanly", async () => {
    const { client } = fakeClient(() => 0.5, { fail: (n) => n === 1 });
    const policy = policy1();
    const lane = new JudgeLane({ policies: [policy], provider: fakeProvider(client, 0.042, "m") });
    const d = await lane.judge(
      policy,
      { result: result(rowsN(3)), runInput: "QUESTION: x", callId: "c" },
      () => {},
    );
    expect(d.rows_abstained).toBe(2);
    expect(d.rows_judged).toBe(1);
    const noAsk = await lane.judge(
      policy,
      { result: result(rowsN(1)), runInput: "no marker here", callId: "c" },
      () => {},
    );
    expect(noAsk.skipped).toBe("no_ask");
    expect(noAsk.calls).toBe(0);
    const shape = await lane.judge(
      policy,
      {
        result: JSON.stringify({ output: { data: "not rows" } }),
        runInput: "QUESTION: x",
        callId: "c",
      },
      () => {},
    );
    expect(shape.skipped).toBe("shape");
    const text = await lane.judge(
      policy,
      { result: "plain text result", runInput: "QUESTION: x", callId: "c" },
      () => {},
    );
    expect(text.skipped).toBe("shape");
  });

  test("three consecutive failures put the lane in cooldown — mid-result too — and it lifts after a minute", async () => {
    const { client, calls } = fakeClient(() => 0.5, { fail: () => true });
    let t = 0;
    const policy = policy1();
    const lane = new JudgeLane({
      policies: [policy],
      provider: fakeProvider(client, 0.042, "m"),
      now: () => t,
    });
    // 20 rows at batch 2 = 10 requests; the lane must stop sending after the third failure
    const d = await lane.judge(
      policy,
      { result: result(rowsN(20)), runInput: "QUESTION: x", callId: "c" },
      () => {},
    );
    expect(calls.length).toBeLessThanOrEqual(4); // 3 failures + at most the batches already in flight
    expect(d.rows_abstained).toBe(20);
    const again = await lane.judge(
      policy,
      { result: result(rowsN(1)), runInput: "QUESTION: x", callId: "c" },
      () => {},
    );
    expect(again.skipped).toBe("cooldown");
    const n = calls.length;
    t = 61_000;
    await lane.judge(
      policy,
      { result: result(rowsN(1)), runInput: "QUESTION: x", callId: "c" },
      () => {},
    );
    expect(calls.length).toBe(n + 1);
  });

  test("a refused request (4xx about the batch) abstains its rows and never pauses the lane", async () => {
    let n = 0;
    const seen: Record<string, unknown>[] = [];
    const policy = policy1();
    const lane = new JudgeLane({
      policies: [policy],
      provider: fakeProvider(
        async () => {
          n++;
          return {
            ok: false,
            error: "bad",
            class: "request",
            status: 400,
            code: "invalid_state",
            latencyMs: 1,
          };
        },
        0.042,
        "m",
      ),
    });
    // 20 rows at batch 2 = 10 requests, every one refused: all ten are still sent
    const d = await lane.judge(
      policy,
      { result: result(rowsN(20)), runInput: "QUESTION: x", callId: "c" },
      (a) => seen.push(a),
    );
    expect(n).toBe(10);
    expect(d.rows_abstained).toBe(20);
    expect(d.skipped).toBeUndefined();
    // the event carries the endpoint's code and the request size, so the cause is visible
    expect(seen[0]).toMatchObject({ "error.class": "request", http_status: 400 });
    expect(seen[0]?.["error.code"]).toBe("invalid_state");
    expect(seen[0]?.request_chars).toBeGreaterThan(0);
    const again = await lane.judge(
      policy,
      { result: result(rowsN(1)), runInput: "QUESTION: x", callId: "c" },
      () => {},
    );
    expect(again.skipped).toBeUndefined(); // no cooldown
    expect(n).toBe(11);
  });

  test("no string leaves with half a character: a clip never splits a pair, a lone surrogate is replaced", async () => {
    const { client, calls } = fakeClient(() => 0.9);
    const policy = policy1();
    const lane = new JudgeLane({ policies: [policy], provider: fakeProvider(client, 0.042, "m") });
    const face = "\u{1F600}";
    const rows = [
      { headline: `${"a".repeat(999)}${face}tail` }, // the 1,000-unit clip lands inside the pair
      { headline: "lone \ud83d high" }, // already broken on arrival
    ];
    await lane.judge(
      policy,
      { result: result(rows), runInput: `QUESTION: ${"q".repeat(1999)}${face}`, callId: "c" },
      () => {},
    );
    const strings: string[] = [];
    const walk = (v: unknown): void => {
      if (typeof v === "string") strings.push(v);
      else if (v && typeof v === "object") for (const x of Object.values(v)) walk(x);
    };
    walk(calls);
    expect(strings.length).toBeGreaterThan(2);
    for (const s of strings) expect(s.isWellFormed()).toBe(true);
    const sent = JSON.stringify(calls);
    expect(sent).toContain(`${"a".repeat(999)}…`); // the pair is dropped whole, not halved
    expect(sent).toContain("lone \ufffd high");
  });

  test("max_rows caps what is judged and counts the rest; the deadline abstains rows with a request still outstanding", async () => {
    const [p] = parseJudgeFile(withRows({ max_rows: 3 })).policies;
    if (!p) throw new Error("policy");
    const { client } = fakeClient(() => 0.5);
    const lane = new JudgeLane({ policies: [p], provider: fakeProvider(client, 0.042, "m") });
    const d = await lane.judge(
      p,
      { result: result(rowsN(5)), runInput: "QUESTION: x", callId: "c" },
      () => {},
    );
    expect(d.rows_judged).toBe(3);
    expect(d.rows_capped).toBe(2);
    expect(d.skipped).toBe("max_rows");
    expect(d.rows_judged + d.rows_abstained + d.rows_capped).toBe(d.rows_in);
    // real elapsed time: each request takes 200 ms, the deadline is 60 ms → nothing completes,
    // and the whole call returns near the deadline, not after every request finished
    const slowC = fakeClient(() => 0.5, { delayMs: 200 });
    const slow = new JudgeLane({
      policies: [policy1()],
      provider: fakeProvider(slowC.client, 0.042, "m"),
    });
    const t0 = performance.now();
    const e = await slow.judge(
      policy1(),
      { result: result(rowsN(10)), runInput: "QUESTION: x", callId: "c", deadlineMs: 60 },
      () => {},
    );
    expect(performance.now() - t0).toBeLessThan(180);
    expect(e.rows_judged).toBe(0);
    expect(e.rows_abstained).toBe(10);
    expect(e.skipped).toBe("deadline");
  });

  test("the run's cancellation stops judging; the in-flight bound holds across parallel results (no barging)", async () => {
    const c = fakeClient(() => 0.5, { delayMs: 30 });
    const policy = policy1();
    const lane = new JudgeLane({
      policies: [policy],
      provider: fakeProvider(c.client, 0.042, "m"),
    });
    // 6 results × 5 batches each, all at once: never more than 4 requests in flight
    const all = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        lane.judge(
          policy,
          { result: result(rowsN(10)), runInput: "QUESTION: x", callId: `c${i}` },
          () => {},
        ),
      ),
    );
    expect(c.peak()).toBeLessThanOrEqual(4);
    expect(all.every((d) => d.rows_judged === 10)).toBe(true);
    const ac = new AbortController();
    const pending = lane.judge(
      policy,
      { result: result(rowsN(10)), runInput: "QUESTION: x", callId: "x", signal: ac.signal },
      () => {},
    );
    ac.abort();
    const d = await pending;
    expect(d.rows_judged).toBe(0);
    expect(d.skipped).toBe("deadline");
    // our own cancellation is not an endpoint failure: the next unrelated result still runs
    const after = await lane.judge(
      policy,
      { result: result(rowsN(1)), runInput: "QUESTION: x", callId: "y" },
      () => {},
    );
    expect(after.skipped).toBeUndefined();
    expect(after.rows_judged).toBe(1);
  });

  test("a pathological row (stringify past the stack) abstains its batch; every worker settles; nothing throws", async () => {
    const deep = `${"[".repeat(60_000)}${"]".repeat(60_000)}`;
    const res = `{"output":{"data":[{"headline":"ok1"},{"headline":"x","roles":${deep}},{"headline":"ok2"},{"headline":"ok3"}]}}`;
    const { client, calls } = fakeClient(() => 0.5);
    const policy = policy1();
    const lane = new JudgeLane({ policies: [policy], provider: fakeProvider(client, 0.042, "m") });
    const d = await lane.judge(
      policy,
      { result: res, runInput: "QUESTION: x", callId: "c" },
      () => {},
    );
    expect(d.rows_judged + d.rows_abstained + d.rows_capped).toBe(d.rows_in);
    expect(calls.length).toBeLessThanOrEqual(2);
    // a throwing telemetry callback loses no row
    const thrower = await lane.judge(
      policy,
      { result: result(rowsN(2)), runInput: "QUESTION: x", callId: "t" },
      () => {
        throw new Error("collector down");
      },
    );
    expect(thrower.rows_judged + thrower.rows_abstained + thrower.rows_capped).toBe(2);
    expect(thrower.rows_judged).toBe(2);
    expect(d.rows_judged).toBeGreaterThanOrEqual(2);
  });
});

describe("config + bundle", () => {
  test("the lane needs key AND egress; safe mode drops it; a bad judge.json fails boot, named", () => {
    const ws = mkdtempSync(join(tmpdir(), "delta-judge-"));
    writeFileSync(join(ws, "judge.json"), raw());
    const off = loadConfig({ DELTA_WORKSPACE: ws, DELTA_JUDGE_KEY: "k" });
    expect(off.judge).toBeUndefined();
    expect(off.judgePolicies).toHaveLength(1);
    const on = loadConfig({ DELTA_WORKSPACE: ws, DELTA_JUDGE_KEY: "k", DELTA_JUDGE_EGRESS: "1" });
    expect(on.judge).toEqual({
      kind: "typesafe",
      url: "https://api.typesafe.ai/v1/systemone",
      key: "k",
      model: "jev-1.13.0",
      timeoutMs: 3_000,
      pricePerMtok: 0.042,
    });
    const safe = loadConfig({
      DELTA_WORKSPACE: ws,
      DELTA_JUDGE_KEY: "k",
      DELTA_JUDGE_EGRESS: "1",
      DELTA_SAFE_MODE: "1",
    });
    expect(safe.judge).toBeUndefined();
    expect(safe.judgePolicies).toEqual([]);
    writeFileSync(join(ws, "judge.json"), '{"version":1,"policies":{"x":{"on":"tool.result"}}}');
    expect(() => loadConfig({ DELTA_WORKSPACE: ws })).toThrow(
      "policies.x: tool must be an exact tool name",
    );
  });

  test("bundle apply seeds judge.json from DELTA_JUDGE_JSON_B64 and refuses a bad one with nothing written", () => {
    const ws = mkdtempSync(join(tmpdir(), "delta-judge-apply-"));
    const good = applyBundle(ws, 4_000, {
      DELTA_JUDGE_JSON_B64: Buffer.from(raw()).toString("base64"),
    });
    expect(good.applied).toEqual(["judge.json"]);
    expect(parseJudgeFile(readFileSync(join(ws, "judge.json"), "utf8")).policies).toHaveLength(1);
    expect(() =>
      applyBundle(ws, 4_000, {
        DELTA_JUDGE_JSON_B64: Buffer.from('{"version":1,"policies":{"x":{}}}').toString("base64"),
      }),
    ).toThrow("policies.x: on must be");
    expect(parseJudgeFile(readFileSync(join(ws, "judge.json"), "utf8")).policies).toHaveLength(1); // untouched
  });
});

describe("exporter consent", () => {
  test("without payload consent a judge.decision exports counters and enums only: no scores, no percentiles", async () => {
    const db = openDb(":memory:");
    const events = new Events(db);
    events.emit(
      "judge.decision",
      { runId: "r1" },
      {
        policy: "rows",
        mode: "shadow",
        tool: "search",
        call_id: "c1",
        rows_in: 1,
        rows_judged: 1,
        rows_abstained: 0,
        rows_capped: 0,
        rows_would_filter: 0,
        scores: "[[0,0.731]]",
        p10: 0.731,
        p50: 0.731,
        calls: 1,
        cost_usd: 0.00001,
        input_tokens: 120,
        latency_ms: 300,
        model: "jev-1.13.0",
        recipe: "alice-hiv-positive",
        recipe_hash: "a".repeat(64),
        effective_hash: "b".repeat(64),
        recipe_status: "draft",
        recipe_adapted: false,
      },
    );
    const received: Record<string, unknown>[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        for (const line of (await req.text()).split("\n").filter(Boolean))
          received.push(JSON.parse(line));
        return new Response("ok");
      },
    });
    try {
      await new Exporter(db, {
        url: `http://localhost:${server.port}/`,
        capturePayloads: false,
      }).flush();
    } finally {
      server.stop();
    }
    const rec = received.find((r) => r["event.name"] === "judge.decision");
    expect(rec?.attributes).toEqual({
      policy: "rows",
      mode: "shadow",
      rows_in: 1,
      rows_judged: 1,
      rows_abstained: 0,
      rows_capped: 0,
      rows_would_filter: 0,
      calls: 1,
      cost_usd: 0.00001,
      input_tokens: 120,
      latency_ms: 300,
      recipe_status: "draft",
      recipe_adapted: false,
      model: "jev-1.13.0",
    });
  });
});

describe("run-loop integration", () => {
  const search = (payload: string): ToolDef => ({
    name: "search",
    description: "search",
    parameters: { type: "object", properties: {} },
    idempotent: true,
    execute: async () => payload,
  });
  // Deliberately awkward JSON: whitespace, integer-like keys, escaped unicode, a huge integer,
  // exponent notation — every shape JSON.stringify would normalize.
  const payload =
    '{"output": {"data": [{"headline":"PM \\u00e9","location":"Paris","email":"x@y.z","id":12345678901234567890,"n":1e2,"roles":["a"]},{"9":"int-key","headline":"Eng","location":"Lyon"}], "next": 7}}';

  test("shadow: byte-identical result, durable checkpoint, projected fields only, both events, cost charged once", async () => {
    const ws = mkdtempSync(join(tmpdir(), "delta-judge-run-"));
    let turn = 0;
    const chat = async () =>
      turn++ === 0 ? toolCallResult("search", {}, "call_s1") : textResult("done");
    const { client, calls } = fakeClient((r) => (String(r.headline).startsWith("PM") ? 0.8 : 0.2));
    const judge = new JudgeLane({
      policies: [policy1()],
      provider: fakeProvider(client, 1_000, "m"),
    });
    const deps = makeDeps(chat as never, new Map([["search", search(payload)]]), {
      workspace: ws,
      judge,
    });
    const queue = new Queue(deps);
    const done = await queue.wait(
      queue.enqueue({ input: "run token abc\nQUESTION: find PMs in Paris\n\nRouting: nlp-search" })
        .id,
    );
    expect(done.status).toBe("done");
    // 1. byte-identical tool result in the message row AND the journal
    const toolRows = (
      deps.db.query("SELECT msg FROM messages WHERE run_id = ?").all(done.id) as { msg: string }[]
    )
      .map((r) => JSON.parse(r.msg))
      .filter((m) => m.role === "tool");
    expect(toolRows).toHaveLength(1);
    expect(toolRows[0].content).toBe(payload);
    const journal = deps.db
      .query("SELECT status, result FROM journal WHERE run_id = ? AND call_id = 'call_s1'")
      .get(done.id) as { status: string; result: string };
    expect(journal.status).toBe("done");
    expect(journal.result).toBe(payload);
    // 2. the judge saw the ask (not the token line, not the routing card) and only the allowlisted fields
    expect(calls).toHaveLength(1);
    expect(calls[0]?.state.ask).toBe("find PMs in Paris");
    const sent = JSON.stringify(calls[0]?.state);
    expect(sent).not.toContain("x@y.z");
    expect(sent).not.toContain("run token");
    expect(sent).not.toContain("Routing");
    expect(calls[0]?.state.rows[0]).toEqual({ headline: "PM é", location: "Paris", roles: ["a"] });
    // 3. events: one judge.call, one judge.decision with the per-row scores, after the tool.result
    const ev = (
      deps.db
        .query(
          "SELECT type, data FROM events WHERE run_id = ? AND type IN ('tool.result','judge.call','judge.decision') ORDER BY id",
        )
        .all(done.id) as { type: string; data: string }[]
    ).map((r) => ({ type: r.type, data: JSON.parse(r.data) }));
    expect(ev.map((e) => e.type)).toEqual(["tool.result", "judge.call", "judge.decision"]);
    const dec = ev[2]?.data;
    expect(dec.rows_judged).toBe(2);
    expect(dec.rows_would_filter).toBe(1);
    expect(JSON.parse(dec.scores)).toEqual([
      [0, 0.8],
      [1, 0.2],
    ]);
    expect(dec.call_id).toBe("call_s1");
    // 4. cost charged once at the test price: 100 tokens * $1000/Mtok = $0.10 on top of two $0.001 turns
    const usage = JSON.parse(done.usage ?? "{}");
    expect(usage.costUsd).toBeGreaterThanOrEqual(0.1);
    expect(usage.costUsd).toBeLessThan(0.2);
  });

  test("tag: the verdict is in the bytes the model reads and in the journal, judged before the checkpoint, rows untouched", async () => {
    const ws = mkdtempSync(join(tmpdir(), "delta-judge-tag-"));
    let turn = 0;
    let seen = "";
    const chat = async (req: { messages: { role: string; content?: string }[] }) => {
      if (turn++ === 0) return toolCallResult("search", {}, "call_t1");
      seen = String(req.messages.find((m) => m.role === "tool")?.content ?? "");
      return textResult("done");
    };
    const { client } = fakeClient((r) => (String(r.headline).startsWith("PM") ? 0.8 : 0.2));
    const tagPolicy = { ...policy1(), mode: "tag" as const };
    const judge = new JudgeLane({
      policies: [tagPolicy],
      provider: fakeProvider(client, 1_000, "m"),
    });
    const deps = makeDeps(chat as never, new Map([["search", search(payload)]]), {
      workspace: ws,
      judge,
    });
    const queue = new Queue(deps);
    const done = await queue.wait(queue.enqueue({ input: "QUESTION: find PMs in Paris" }).id);
    expect(done.status).toBe("done");
    const toolRows = (
      deps.db.query("SELECT msg FROM messages WHERE run_id = ?").all(done.id) as { msg: string }[]
    )
      .map((r) => JSON.parse(r.msg))
      .filter((m) => m.role === "tool");
    const content = toolRows[0].content as string;
    expect(content.startsWith('{"_judge":')).toBe(true);
    expect(content.slice(content.indexOf('"output"'))).toBe(
      payload.slice(payload.indexOf('"output"')),
    );
    const block = JSON.parse(content)._judge;
    expect(block.matched).toEqual([0]);
    expect(block.rejected).toEqual([1]);
    expect(block.unknown).toEqual([]);
    // the model read exactly the tagged bytes; the journal holds the same bytes (a replay is already tagged)
    expect(seen).toBe(content);
    const journal = deps.db
      .query("SELECT result FROM journal WHERE run_id = ? AND call_id = 'call_t1'")
      .get(done.id) as { result: string };
    expect(journal.result).toBe(content);
    const ev = (
      deps.db
        .query(
          "SELECT type, data FROM events WHERE run_id = ? AND type IN ('tool.result','judge.call','judge.decision') ORDER BY id",
        )
        .all(done.id) as { type: string; data: string }[]
    ).map((r) => ({ type: r.type, data: JSON.parse(r.data) }));
    expect(ev.map((e) => e.type)).toEqual(["judge.call", "judge.decision", "tool.result"]);
    expect(ev[1]?.data.mode).toBe("tag");
    expect(ev[1]?.data.tagged).toBe(true);
    expect(ev[1]?.data).toMatchObject({ tag_matched: 1, tag_rejected: 1, tag_unknown: 0 });
  });

  test("when: only calls whose argument matches are judged; the rest reach the model untouched", async () => {
    const ws = mkdtempSync(join(tmpdir(), "delta-judge-when-"));
    let turn = 0;
    const seen: string[] = [];
    const chat = async (req: { messages: { role: string; content?: string }[] }) => {
      const tools = req.messages.filter((m) => m.role === "tool");
      if (tools.length) seen.push(String(tools[tools.length - 1]?.content));
      turn++;
      if (turn === 1) return toolCallResult("search", { endpoint: "company-search" }, "call_w1");
      if (turn === 2) return toolCallResult("search", { endpoint: "people-search" }, "call_w2");
      return textResult("done");
    };
    const { client, calls } = fakeClient((r) => (String(r.headline).startsWith("PM") ? 0.8 : 0.2));
    const judge = new JudgeLane({
      policies: [
        {
          ...policy1(),
          mode: "tag" as const,
          when: { arg: "endpoint", matches: ["people-search"] },
        },
      ],
      provider: fakeProvider(client, 1_000, "m"),
    });
    const deps = makeDeps(chat as never, new Map([["search", search(payload)]]), {
      workspace: ws,
      judge,
    });
    const queue = new Queue(deps);
    const done = await queue.wait(queue.enqueue({ input: "QUESTION: find PMs in Paris" }).id);
    expect(done.status).toBe("done");
    expect(seen[0]).toBe(payload); // company-search: byte-identical, never judged
    expect(seen[1]?.startsWith('{"_judge":')).toBe(true); // people-search: tagged
    expect(calls).toHaveLength(1);
    const decisions = deps.db
      .query("SELECT data FROM events WHERE run_id = ? AND type = 'judge.decision'")
      .all(done.id) as { data: string }[];
    expect(decisions.map((d) => JSON.parse(d.data).call_id)).toEqual(["call_w2"]);
  });

  test("a replayed journal row (crash after execution) is never re-judged; an unmatched tool is never judged", async () => {
    const ws = mkdtempSync(join(tmpdir(), "delta-judge-run2-"));
    let turn = 0;
    const chat = async () =>
      turn++ === 0 ? toolCallResult("search", {}, "call_r1") : textResult("done");
    const { client, calls } = fakeClient(() => 0.5);
    const deps = makeDeps(chat as never, new Map([["search", search(payload)]]), {
      workspace: ws,
      judge: new JudgeLane({ policies: [policy1()], provider: fakeProvider(client, 0.042, "m") }),
    });
    const queue = new Queue(deps);
    const run = queue.enqueue({ input: "QUESTION: x" });
    // The crash shape: the tool already executed and journaled `done`, the message row never landed.
    deps.db
      .query(
        "INSERT INTO journal (run_id, call_id, tool, args, status, result, created_at, finished_at) VALUES (?, 'call_r1', 'search', '{}', 'done', ?, ?, ?)",
      )
      .run(run.id, payload, Date.now(), Date.now());
    const done = await queue.wait(run.id);
    expect(done.status).toBe("done");
    expect(calls).toHaveLength(0);

    const other: ToolDef = { ...search(payload), name: "other" };
    let t2 = 0;
    const chat2 = async () => (t2++ === 0 ? toolCallResult("other", {}, "c1") : textResult("done"));
    const c2 = fakeClient(() => 0.5);
    const deps2 = makeDeps(chat2 as never, new Map([["other", other]]), {
      workspace: mkdtempSync(join(tmpdir(), "delta-judge-run3-")),
      judge: new JudgeLane({
        policies: [policy1()],
        provider: fakeProvider(c2.client, 0.042, "m"),
      }),
    });
    const q2 = new Queue(deps2);
    expect((await q2.wait(q2.enqueue({ input: "QUESTION: x" }).id)).status).toBe("done");
    expect(c2.calls).toHaveLength(0);
  });
});

describe("the provider spec", () => {
  const base = () =>
    JSON.stringify({
      version: 1,
      policies: {
        p: {
          on: "tool.result",
          tool: "search",
          rows: "output.data",
          row_fields: ["headline"],
          ask: { literal: "x" },
          questions: { fits: { instructions: "?" } },
        },
      },
    });
  test("chat needs no key and no egress, rides the utility model by default, and is off in safe mode; a bad spec fails boot", () => {
    const ws = mkdtempSync(join(tmpdir(), "delta-judge-"));
    const withProvider = (provider: unknown) => JSON.stringify({ ...JSON.parse(base()), provider });
    writeFileSync(join(ws, "judge.json"), withProvider({ kind: "chat" }));
    const chat = loadConfig({ DELTA_WORKSPACE: ws });
    expect(chat.judge).toEqual({
      kind: "chat",
      model: "anthropic/claude-haiku-4.5",
      timeoutMs: 8_000,
    });
    writeFileSync(
      join(ws, "judge.json"),
      withProvider({ kind: "chat", model: "openai/gpt-6-mini" }),
    );
    expect(loadConfig({ DELTA_WORKSPACE: ws, DELTA_JUDGE_MODEL: "x" }).judge).toMatchObject({
      model: "openai/gpt-6-mini", // the file wins over the env
    });
    expect(loadConfig({ DELTA_WORKSPACE: ws, DELTA_SAFE_MODE: "1" }).judge).toBeUndefined();
    expect(() => parseJudgeFile(withProvider({ kind: "llm" }))).toThrow("kind must be");
    expect(() => parseJudgeFile(withProvider({ kind: "typesafe", model: "x" }))).toThrow(
      "DELTA_JUDGE_MODEL",
    );
    expect(() => parseJudgeFile(withProvider({ kind: "chat", url: "x" }))).toThrow("unknown key");
    // typesafe stays the default and still needs the key + egress
    writeFileSync(join(ws, "judge.json"), withProvider({ kind: "typesafe" }));
    expect(loadConfig({ DELTA_WORKSPACE: ws, DELTA_JUDGE_KEY: "k" }).judge).toBeUndefined();
    expect(
      loadConfig({ DELTA_WORKSPACE: ws, DELTA_JUDGE_KEY: "k", DELTA_JUDGE_EGRESS: "1" }).judge,
    ).toMatchObject({ kind: "typesafe", model: "jev-1.13.0" });
  });
});

describe("filter mode", () => {
  const search = (payload: string): ToolDef => ({
    name: "search",
    description: "search",
    parameters: { type: "object", properties: {} },
    idempotent: true,
    execute: async () => payload,
  });
  const payload =
    '{"output":{"data":[{"headline":"PM","location":"Paris"},{"headline":"Eng","location":"Lyon"}]}}';
  const fp = (over: Partial<JudgePolicy> = {}): JudgePolicy => ({
    ...policy1(),
    mode: "filter",
    threshold: { fits: 0.5 },
    ...over,
  });
  const decide = (rowScores: [number, Record<string, number>][], rowsIn: number): Decision => ({
    policy: "p",
    mode: "filter",
    tool: "search",
    call_id: "c",
    rows_in: rowsIn,
    rows_judged: rowScores.length,
    rows_abstained: rowsIn - rowScores.length,
    rows_empty: 0,
    rows_capped: 0,
    rows_would_filter: 0,
    scores: rowScores.map(([i, s]) => [i, s.fits ?? 0]),
    row_scores: rowScores,
    calls: 1,
    cost_usd: 0,
    charged_usd: 0,
    input_tokens: 0,
    latency_ms: 0,
    model: "m",
    now: 0,
  });
  test("replaces rejected object rows in place in the one list that resolved; unknown rows stay; every index still names its original row", () => {
    const result = JSON.stringify({
      total: 4,
      output: {
        data: [
          { headline: "PM a", location: "Paris" },
          { headline: "Eng", location: "Lyon" },
          { headline: "PM b", location: "Paris" },
          { headline: "?", location: "Nice" },
        ],
      },
    });
    const d = decide(
      [
        [0, { fits: 0.9 }],
        [1, { fits: 0.1 }],
        [2, { fits: 0.8 }],
      ],
      4,
    );
    const f = filterResult(result, fp(), d, "/spill/x.judge-source.txt");
    expect("text" in f).toBe(true);
    if (!("text" in f)) return;
    const out = JSON.parse(f.text);
    expect(Object.keys(out)[0]).toBe("_judge");
    // A producer that saves by position (`output.data[2]`, resolved against its stored copy)
    // still finds the same person: the rejected row is a marker in its own slot, not a splice.
    expect(out.output.data).toEqual([
      { headline: "PM a", location: "Paris" },
      REMOVED_ROW,
      { headline: "PM b", location: "Paris" },
      { headline: "?", location: "Nice" },
    ]);
    expect(out.total).toBe(4); // counts elsewhere untouched
    expect(out._judge).toMatchObject({
      mode: "filter",
      rows: 4,
      kept: 3,
      removed: 1,
      matched: [0, 2],
      rejected: [1],
      unknown: [3],
      full: "/spill/x.judge-source.txt",
    });
    expect(out._judge.source_indices).toBeUndefined();
    expect(f.counts).toEqual({ matched: 2, rejected: 1, unknown: 1 });
  });
  test("columnar tuples are kept whole with their header; bulk pages, an over-cap view, an empty list and a tagged result fall back", () => {
    const columnar = JSON.stringify({
      output: {
        data: [
          ["PM", "Paris", "extra"],
          ["Eng", "Lyon", "extra"],
        ],
        data_columns: ["headline", "location", "untouched"],
      },
    });
    const d = decide(
      [
        [0, { fits: 0.9 }],
        [1, { fits: 0.1 }],
      ],
      2,
    );
    const f = filterResult(columnar, fp(), d, "/f");
    if (!("text" in f)) throw new Error(f.reason);
    const out = JSON.parse(f.text);
    expect(out.output.data).toEqual([["PM", "Paris", "extra"], REMOVED_ROW]);
    expect(out.output.data_columns).toEqual(["headline", "location", "untouched"]);
    // every row rejected: every slot is a marker, the list keeps its length
    const all = filterResult(
      columnar,
      fp(),
      decide(
        [
          [0, { fits: 0.1 }],
          [1, { fits: 0.1 }],
        ],
        2,
      ),
      "/f",
    );
    if (!("text" in all)) throw new Error(all.reason);
    expect(JSON.parse(all.text).output.data).toEqual([REMOVED_ROW, REMOVED_ROW]);
    expect(JSON.parse(all.text)._judge.kept).toBe(0);
    const bulk = JSON.stringify({
      _bulk: true,
      output: { data: [[{ headline: "PM" }], [{ headline: "Eng" }]] },
    });
    expect(filterResult(bulk, fp({ bulk: "_bulk" }), d, "/f")).toEqual({ reason: "bulk" });
    expect(filterResult(columnar, fp(), d, "/f", 50)).toEqual({ reason: "cap" });
    expect(
      filterResult('{"_judge":{},"output":{"data":[{"headline":"x"}]}}', fp(), d, "/f"),
    ).toEqual({
      reason: "shape",
    });
    expect(filterResult("[1,2]", fp(), d, "/f")).toEqual({ reason: "shape" });
  });
  test("run loop: the model reads the filtered rows, the journal holds them, the untouched result is in the engine's file and is what a call_id source resolves to", async () => {
    const ws = mkdtempSync(join(tmpdir(), "delta-judge-filter-"));
    let turn = 0;
    let seen = "";
    const chat = async (req: { messages: { role: string; content?: string }[] }) => {
      if (turn++ === 0) return toolCallResult("search", {}, "call_f1");
      seen = String(req.messages.find((m) => m.role === "tool")?.content ?? "");
      return textResult("done");
    };
    const { client } = fakeClient((r) => (String(r.headline).startsWith("PM") ? 0.8 : 0.2));
    const judge = new JudgeLane({ policies: [fp()], provider: fakeProvider(client, 1_000, "m") });
    const deps = makeDeps(chat as never, new Map([["search", search(payload)]]), {
      workspace: ws,
      judge,
    });
    const queue = new Queue(deps);
    const done = await queue.wait(queue.enqueue({ input: "QUESTION: find PMs in Paris" }).id);
    expect(done.status).toBe("done");
    const out = JSON.parse(seen);
    expect(out._judge).toMatchObject({ mode: "filter", removed: 1, kept: 1, matched: [0] });
    expect(out.output.data).toEqual([JSON.parse(payload).output.data[0], REMOVED_ROW]);
    const journal = deps.db
      .query("SELECT result FROM journal WHERE run_id = ? AND call_id = 'call_f1'")
      .get(done.id) as { result: string };
    expect(journal.result).toBe(seen);
    expect(readFileSync(out._judge.full, "utf8")).toBe(payload);
    const ev = deps.db
      .query("SELECT data FROM events WHERE run_id = ? AND type = 'judge.decision'")
      .all(done.id) as { data: string }[];
    expect(JSON.parse(ev[0]?.data ?? "{}")).toMatchObject({
      mode: "filter",
      filtered: true,
      removed: 1,
      tagged: true,
      tag_rejected: 1,
    });
  });
});

describe("filter mode on unusual row paths", () => {
  test("a hyphenated key and an indexed slot are edited in place", () => {
    const p: JudgePolicy = {
      ...policy1(),
      rows: ["output.row-data", "output.pages[0]"],
      mode: "filter",
      threshold: { fits: 0.5 },
    };
    const d: Decision = {
      policy: "p",
      mode: "filter",
      tool: "search",
      call_id: "c",
      rows_in: 2,
      rows_judged: 2,
      rows_abstained: 0,
      rows_empty: 0,
      rows_capped: 0,
      rows_would_filter: 0,
      scores: [
        [0, 0.9],
        [1, 0.1],
      ],
      row_scores: [
        [0, { fits: 0.9 }],
        [1, { fits: 0.1 }],
      ],
      calls: 1,
      cost_usd: 0,
      charged_usd: 0,
      input_tokens: 0,
      latency_ms: 0,
      model: "m",
      now: 0,
    };
    const hyphen = JSON.stringify({
      output: { "row-data": [{ headline: "PM" }, { headline: "Eng" }] },
    });
    const h = filterResult(hyphen, p, d, "/f");
    if (!("text" in h)) throw new Error(h.reason);
    expect(JSON.parse(h.text).output["row-data"]).toEqual([{ headline: "PM" }, REMOVED_ROW]);
    const nested: JudgePolicy = { ...p, rows: ["output.pages[0][1]"] };
    const deep = JSON.stringify({
      output: { pages: [[[], [{ headline: "PM" }, { headline: "Eng" }]]] },
    });
    const n = filterResult(deep, nested, d, "/f");
    if (!("text" in n)) throw new Error(n.reason);
    expect(JSON.parse(n.text).output.pages).toEqual([[[], [{ headline: "PM" }, REMOVED_ROW]]]);
    const indexed = JSON.stringify({
      output: { pages: [[{ headline: "PM" }, { headline: "Eng" }], [{ headline: "x" }]] },
    });
    const i = filterResult(indexed, p, d, "/f");
    if (!("text" in i)) throw new Error(i.reason);
    expect(JSON.parse(i.text).output.pages).toEqual([
      [{ headline: "PM" }, REMOVED_ROW],
      [{ headline: "x" }],
    ]);
  });
});
