import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  JudgeLane,
  parseJudgeFile,
  policyApplies,
  requireApplies,
  withRequiredJudge,
} from "../src/judge";
import type { JudgeResult } from "../src/judge-providers";
import { fsRecipeStore, recipeHash } from "../src/judge-recipes";
import { parsePerCallJudgment, validateRequiredDefaults } from "../src/judge-tool";
import { Queue } from "../src/queue";
import type { ToolDef } from "../src/tools";
import { fakeProvider } from "./_judge-fakes";
import { makeDeps, textResult, toolCallResult } from "./helpers";

const DEF = {
  judge_fields: ["headline", "location"],
  questions: { fits: { instructions: "Does `row` fit `ask`?" } },
  threshold: 0.3,
  return: "matches" as const,
};
const HASH = recipeHash(DEF);

const FILE = (over: Record<string, unknown> = {}) => ({
  version: 1,
  tool: {
    enabled: true,
    fields: { fetch: ["headline", "location", "roles"], "*": ["headline"] },
    budget: {
      max_cost_per_run_usd: 1,
      max_rows_per_call: 50,
      max_questions: 4,
      deadline_ms: 5_000,
    },
    recipes: { promoted: { fits: HASH }, default: "fits" },
  },
  policies: {
    rows: {
      on: "tool.result",
      tool: "fetch",
      rows: ["output.data"],
      row_fields: ["headline", "location"],
      ask: { from: "run.input", after: "QUESTION:" },
      questions: DEF.questions,
      mode: "tag",
      threshold: { fits: 0.3 },
      require: {
        when: { arg: "operation", matches: ["people-search", "nlp-search/run"] },
        unless: { arg: "pageSize", lte: 5 },
        arg: "judge",
        default: "fits",
      },
      ...over,
    },
  },
});

describe("require: the rule", () => {
  test("a policy `when` scopes the rule: a call outside it is neither judged nor required", () => {
    const p = parseJudgeFile(
      JSON.stringify(
        FILE({
          when: { arg: "operation", matches: ["people-search", "nlp-search/run", "people-count"] },
        }),
      ),
    ).policies[0]!;
    expect(policyApplies(p, { operation: "company-search" })).toBe(false);
    expect(requireApplies(p, { operation: "company-search" })).toBe(false);
    expect(requireApplies(p, { operation: "nlp-search/run" })).toBe(true);
    expect(policyApplies(p, { operation: "people-count" })).toBe(true); // judged, not required
    expect(requireApplies(p, { operation: "people-count" })).toBe(false);
    // a judgment required where the policy does not judge would be asked for and ignored
    expect(() =>
      parseJudgeFile(
        JSON.stringify(FILE({ when: { arg: "operation", matches: ["nlp-search/run"] } })),
      ),
    ).toThrow("require.when must sit inside the policy's when");
    expect(policyApplies({}, { anything: 1 })).toBe(true);
    expect(() => parseJudgeFile(JSON.stringify(FILE({ when: { arg: "operation" } })))).toThrow(
      "when must be {arg: <name>, matches: [non-empty strings]}",
    );
  });

  test("parses; needs mode tag, an enabled tool section and a promoted default; applies on trusted arguments only", () => {
    const f = parseJudgeFile(JSON.stringify(FILE()));
    const p = f.policies[0]!;
    expect(p.require?.default).toBe("fits");
    expect(requireApplies(p, { operation: "people-search" })).toBe(true);
    expect(requireApplies(p, { operation: "people-search", pageSize: 5 })).toBe(false);
    expect(requireApplies(p, { operation: "people-search", pageSize: 50 })).toBe(true);
    expect(requireApplies(p, { operation: "people-count" })).toBe(false);
    expect(requireApplies(p, {})).toBe(false);
    // dot paths: the gateway's shape is {endpoint, body: {pageSize}}
    const g = parseJudgeFile(
      JSON.stringify(
        FILE({
          require: {
            when: { arg: "endpoint", matches: ["people-search", "nlp-search/run"] },
            unless: { arg: "body.pageSize", lte: 10 },
            arg: "judge",
            default: "fits",
          },
        }),
      ),
    ).policies[0]!;
    expect(requireApplies(g, { endpoint: "people-search", body: { pageSize: 100 } })).toBe(true);
    expect(requireApplies(g, { endpoint: "people-search", body: { pageSize: 10 } })).toBe(false);
    expect(requireApplies(g, { endpoint: "people-search", body: {} })).toBe(true);
    expect(requireApplies(g, { endpoint: "kitchen-sink/person", body: {} })).toBe(false);
    expect(() => parseJudgeFile(JSON.stringify(FILE({ mode: "shadow" })))).toThrow(
      "require needs mode tag",
    );
    const noTool = FILE();
    (noTool as { tool?: unknown }).tool = undefined;
    expect(() => parseJudgeFile(JSON.stringify(noTool))).toThrow("enabled tool section");
    const unpromoted = FILE() as unknown as { tool: { recipes: unknown } };
    unpromoted.tool.recipes = { promoted: {} };
    expect(() => parseJudgeFile(JSON.stringify(unpromoted))).toThrow("must be a promoted recipe");
    expect(() =>
      parseJudgeFile(
        JSON.stringify(
          FILE({ require: { when: { arg: "op", matches: [] }, arg: "judge", default: "fits" } }),
        ),
      ),
    ).toThrow("require.when");
    expect(() =>
      parseJudgeFile(
        JSON.stringify(
          FILE({ require: { when: { arg: "op", matches: ["x"] }, arg: "judge", default: "Fits" } }),
        ),
      ),
    ).toThrow("require.default");
  });

  test("withRequiredJudge amends the schema once, refuses a bare qualifying call, strips the judgment, leaves other calls alone", async () => {
    const p = parseJudgeFile(JSON.stringify(FILE())).policies[0]!;
    const seen: Record<string, unknown>[] = [];
    const def: ToolDef = {
      name: "fetch",
      description: "fetch things",
      parameters: { type: "object", properties: { operation: { type: "string" } } },
      idempotent: true,
      execute: async (args) => {
        seen.push(args);
        return "ok";
      },
    };
    const w = withRequiredJudge(def, p);
    const props = (w.parameters as { properties: Record<string, unknown> }).properties;
    expect(Object.keys(props)).toEqual(["operation", "judge"]);
    expect(String((props.judge as { description: string }).description)).toContain(
      "people-search, nlp-search/run",
    );
    expect(w.description).toContain("A judge is required on list fetches");
    expect(String((props.judge as { description: string }).description)).toContain(
      "one yes/no question per rule the ask states",
    );
    // promoted recipes are named at the call site; the default is not repeated
    const withShelf = withRequiredJudge(def, p, [
      { name: "fits", purpose: "generic" },
      { name: "bdr-sdr", purpose: "junior BDR/SDR: IC seat, tenure via screen, degree year" },
    ]);
    const desc = String(
      (withShelf.parameters as { properties: Record<string, { description: string }> }).properties
        .judge?.description,
    );
    expect(desc).toContain("bdr-sdr (junior BDR/SDR: IC seat, tenure via screen, degree year)");
    expect(desc).not.toContain("fits (generic)");
    // an operator hint rides at the end of the parameter's description; the engine names no product
    const hinted = withRequiredJudge(
      def,
      parseJudgeFile(
        JSON.stringify(
          FILE({
            require: {
              when: { arg: "operation", matches: ["people-search"] },
              arg: "judge",
              default: "fits",
              hint: "For date, tenure and degree rules pass `screen` on the same call.",
            },
          }),
        ),
      ).policies[0]!,
    );
    expect(
      String(
        (hinted.parameters as { properties: Record<string, { description: string }> }).properties
          .judge?.description,
      ),
    ).toMatch(/row indices\. For date, tenure and degree rules pass `screen` on the same call\.$/);
    expect(() =>
      parseJudgeFile(
        JSON.stringify(
          FILE({
            require: {
              when: { arg: "operation", matches: ["people-search"] },
              arg: "judge",
              default: "fits",
              hint: "x".repeat(401),
            },
          }),
        ),
      ),
    ).toThrow("require.hint");
    expect((w.parameters as { required?: unknown }).required).toBeUndefined();
    // the same input amends the same way (a stable schema hash), and a collision is a boot error
    expect(JSON.stringify(withRequiredJudge(def, p).parameters)).toBe(JSON.stringify(w.parameters));
    expect(() => withRequiredJudge(w, p)).toThrow('already has a "judge" parameter');
    const ctx = {} as never;
    expect(await w.execute({ operation: "people-search" }, ctx)).toContain(
      "this fetch needs a judge",
    );
    expect(seen).toHaveLength(0);
    expect(await w.execute({ operation: "people-search", judge: { recipe: "fits" } }, ctx)).toBe(
      "ok",
    );
    expect(seen[0]).toEqual({ operation: "people-search" }); // stripped before the tool sees it
    expect(await w.execute({ operation: "people-count" }, ctx)).toBe("ok");
    expect(seen[1]).toEqual({ operation: "people-count" });
  });

  test("parsePerCallJudgment: a promoted recipe, adapted wholesale, revalidated against the rails; another run's draft refused", () => {
    const rails = parseJudgeFile(JSON.stringify(FILE())).tool!;
    const ws = mkdtempSync(join(tmpdir(), "req-"));
    // seeded through a store with no pin (a pinned name refuses saves by design)
    const author = fsRecipeStore(ws, { drafts: "own", promoted: {} }, "run-a", {
      model: "m",
      engine: "e",
    });
    author.save("fits", "p", DEF, false);
    author.save("mine", "p", DEF, false);
    const other = fsRecipeStore(ws, { ...rails.recipes, drafts: "all" }, "run-b", {
      model: "m",
      engine: "e",
    });
    const j = parsePerCallJudgment({ recipe: "fits" }, rails, "fetch", other);
    expect(j.recipe).toEqual({ name: "fits", hash: HASH, status: "promoted", adapted: false });
    expect(j.effective_hash).toBe(HASH);
    expect(j.threshold).toBe(0.3);
    const adapted = parsePerCallJudgment(
      {
        recipe: "fits",
        questions: { senior: { instructions: "Is `row.headline` senior?" } },
        judge_fields: ["headline"],
      },
      rails,
      "fetch",
      other,
    );
    expect(adapted.recipe?.adapted).toBe(true);
    expect(Object.keys(adapted.questions)).toEqual(["fits", "senior"]); // ADDED to the recipe's, not replacing
    const swapped = parsePerCallJudgment(
      {
        recipe: "fits",
        questions: { senior: { instructions: "Is `row.headline` senior?" } },
        replace: true,
      },
      rails,
      "fetch",
      other,
    );
    expect(Object.keys(swapped.questions)).toEqual(["senior"]);
    expect(() =>
      parsePerCallJudgment(
        { recipe: "fits", questions: { fits: { instructions: "x" } } },
        rails,
        "fetch",
        other,
      ),
    ).toThrow("already in the recipe");
    expect(adapted.effective_hash).not.toBe(HASH);
    expect(() => parsePerCallJudgment({ recipe: "mine" }, rails, "fetch", other)).toThrow(
      "another run's draft",
    );
    expect(() =>
      parsePerCallJudgment({ recipe: "fits", judge_fields: ["email"] }, rails, "fetch", other),
    ).toThrow("not allowed by the operator");
    expect(() => parsePerCallJudgment({ threshold: 0.5 }, rails, "fetch", other)).toThrow(
      "recipe name, or questions",
    );
    expect(() =>
      parsePerCallJudgment({ recipe: "fits", source: { call_id: "x" } }, rails, "fetch", other),
    ).toThrow('unknown key "source"');
    expect(() => parsePerCallJudgment("fits", rails, "fetch", other)).toThrow("must be an object");
    const own = parsePerCallJudgment(
      { questions: { q: { instructions: "Does `row` fit?" } } },
      rails,
      "fetch",
      other,
    );
    expect(own.recipe).toBeUndefined();
    expect(own.judge_fields).toEqual(["headline", "location", "roles"]); // the allowlist fills the fields
    // adapted is semantic: passing the recipe's own threshold changes nothing
    expect(
      parsePerCallJudgment({ recipe: "fits", threshold: 0.3 }, rails, "fetch", other).recipe
        ?.adapted,
    ).toBe(false);
    // a replaced question set drops the recipe's combine; a caller's combine rides through
    author.save(
      "two",
      "p",
      {
        ...DEF,
        questions: { a: { instructions: "A `row`?" }, b: { instructions: "B `row`?" } },
        combine: { all: ["a", "b"] },
      },
      false,
    );
    const rails2 = { ...rails, recipes: { ...rails.recipes, drafts: "all" as const } };
    const added = parsePerCallJudgment(
      { recipe: "two", questions: { c: { instructions: "C `row`?" } } },
      rails2,
      "fetch",
      author,
    );
    expect(Object.keys(added.questions)).toEqual(["a", "b", "c"]);
    expect(added.combine).toBeUndefined(); // all over the union
    // a caller combine cannot route around the recipe's question while adding (codex)
    expect(() =>
      parsePerCallJudgment(
        { recipe: "two", questions: { c: { instructions: "C `row`?" } }, combine: { all: ["c"] } },
        rails2,
        "fetch",
        author,
      ),
    ).toThrow("not accepted when adding");
    const replaced = parsePerCallJudgment(
      { recipe: "two", questions: { c: { instructions: "C `row`?" } }, replace: true },
      rails2,
      "fetch",
      author,
    );
    expect(Object.keys(replaced.questions)).toEqual(["c"]);
    expect(replaced.combine).toBeUndefined();
    const anyOf = parsePerCallJudgment(
      { recipe: "two", combine: { any: ["a", "b"] } },
      rails2,
      "fetch",
      author,
    );
    expect(anyOf.combine).toEqual({ any: ["a", "b"] });
    // boot validation: the default must be on the shelf, pinned, and valid for the tool
    validateRequiredDefaults(parseJudgeFile(JSON.stringify(FILE())).policies, rails, other);
    const empty = fsRecipeStore(mkdtempSync(join(tmpdir(), "req-empty-")), rails.recipes, "boot", {
      model: "m",
      engine: "e",
    });
    expect(() =>
      validateRequiredDefaults(parseJudgeFile(JSON.stringify(FILE())).policies, rails, empty),
    ).toThrow('require.default "fits" is not usable');
    const drifted = { ...rails, recipes: { ...rails.recipes, promoted: { fits: "0".repeat(64) } } };
    const driftedStore = fsRecipeStore(ws, drifted.recipes, "boot", { model: "m", engine: "e" });
    expect(() =>
      validateRequiredDefaults(
        parseJudgeFile(JSON.stringify(FILE())).policies,
        drifted,
        driftedStore,
      ),
    ).toThrow("not usable");
  });
});

describe("require: the run loop", () => {
  const payload =
    '{"output":{"data":[{"headline":"PM","location":"Paris"},{"headline":"Eng","location":"Lyon"}]}}';
  function fakeClient(score: (r: Record<string, unknown>, q: string) => number) {
    const calls: { questions: Record<string, unknown> }[] = [];
    const client = async (batch: {
      rows: Record<string, unknown>[];
      questions: Record<string, unknown>;
    }): Promise<JudgeResult> => {
      const questions = batch.questions;
      calls.push({ questions });
      const scores: Record<string, number> = {};
      for (const id of Object.keys(questions)) {
        const [qn, jj] = id.split("__");
        scores[id] = score(batch.rows[Number(jj)] ?? {}, qn ?? "");
      }
      return {
        ok: true,
        scores,
        inputTokens: 100,
        costUsd: 0,
        model: "m",
        modelMatched: true,
        latencyMs: 1,
      };
    };
    return { client, calls };
  }
  const fetchTool = (seen: Record<string, unknown>[]): ToolDef => ({
    name: "fetch",
    description: "fetch",
    parameters: { type: "object", properties: { operation: { type: "string" } } },
    idempotent: true,
    execute: async (args) => {
      seen.push(args);
      return payload;
    },
  });

  async function run(
    callArgs: Record<string, unknown>,
    score: (r: Record<string, unknown>, q: string) => number = (r) =>
      String(r.headline) === "PM" ? 0.9 : 0.1,
  ) {
    const ws = mkdtempSync(join(tmpdir(), "req-run-"));
    fsRecipeStore(ws, { drafts: "own", promoted: {} }, "bundle", {
      model: "m",
      engine: "e",
    }).save("fits", "p", DEF, false);
    const file = parseJudgeFile(JSON.stringify(FILE()));
    const { client, calls } = fakeClient(score);
    const judge = new JudgeLane({
      policies: file.policies,
      provider: fakeProvider(client, 1, "m"),
    });
    const seen: Record<string, unknown>[] = [];
    const wrapped = withRequiredJudge(fetchTool(seen), file.policies[0]!);
    let turn = 0;
    let read = "";
    const chat = async (req: { messages: { role: string; content?: string }[] }) => {
      if (turn++ === 0) return toolCallResult("fetch", callArgs, "call_r1");
      read = String(req.messages.find((m) => m.role === "tool")?.content ?? "");
      return textResult("done");
    };
    const deps = makeDeps(chat as never, new Map([["fetch", wrapped]]), {
      workspace: ws,
      judge,
      judgeTool: file.tool,
    });
    const queue = new Queue(deps);
    const done = await queue.wait(queue.enqueue({ input: "QUESTION: find PMs" }).id);
    const journal = deps.db
      .query("SELECT args, result FROM journal WHERE run_id = ? AND call_id = 'call_r1'")
      .get(done.id) as { args: string; result: string };
    const decisions = (
      deps.db
        .query("SELECT data FROM events WHERE run_id = ? AND type = 'judge.decision' ORDER BY id")
        .all(done.id) as { data: string }[]
    ).map((r) => JSON.parse(r.data));
    const order = (
      deps.db
        .query(
          "SELECT type FROM events WHERE run_id = ? AND type IN ('judge.require','tool.call','judge.call','judge.decision','tool.result') ORDER BY id",
        )
        .all(done.id) as { type: string }[]
    ).map((r) => r.type);
    return { done, seen, read, journal, decisions, calls, order };
  }

  test("a qualifying fetch without a judge is refused before anything runs; the intent stays in the journal", async () => {
    const { done, seen, read, journal, decisions } = await run({
      operation: "people-search",
      pageSize: 50,
    });
    expect(done.status).toBe("done");
    expect(seen).toHaveLength(0);
    expect(read).toContain("this fetch needs a judge");
    expect(read).toContain('{"judge": {"recipe": "fits"}}');
    expect(journal.result).toContain("this fetch needs a judge");
    expect(JSON.parse(journal.args)).toEqual({ operation: "people-search", pageSize: 50 });
    expect(decisions).toHaveLength(0);
  });

  test("with the default recipe: fetched without the judgment, tagged with it, decision origin require", async () => {
    const { seen, read, journal, decisions, calls } = await run({
      operation: "people-search",
      judge: { recipe: "fits" },
    });
    expect(seen).toEqual([{ operation: "people-search" }]); // stripped
    expect(read.startsWith('{"_judge":')).toBe(true);
    const block = JSON.parse(read)._judge;
    expect(block.matched).toEqual([0]);
    expect(block.rejected).toEqual([1]);
    expect(JSON.parse(journal.args).judge).toEqual({ recipe: "fits" }); // the agent's decision, kept
    expect(journal.result).toBe(read);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({
      origin: "require",
      tagged: true,
      recipe: "fits",
      recipe_status: "promoted",
      recipe_adapted: false,
      effective_hash: HASH,
    });
    expect(JSON.parse(decisions[0].effective_definition)).toEqual(DEF);
    expect(calls[0]?.questions.fits__0).toBeDefined();
  });

  test("the resolved judgment is on record before the fetch; a caller's any-combine decides", async () => {
    const { order } = await run({ operation: "people-search", judge: { recipe: "fits" } });
    expect(order.indexOf("judge.require")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("judge.require")).toBeLessThan(order.indexOf("judge.call"));
    expect(order.indexOf("judge.call")).toBeLessThan(order.indexOf("tool.result"));
    const { read, calls } = await run(
      {
        operation: "people-search",
        judge: {
          questions: { a: { instructions: "A `row`?" }, b: { instructions: "B `row`?" } },
          combine: { any: ["a", "b"] },
          judge_fields: ["headline"],
        },
      },
      (_r: Record<string, unknown>, q: string) => (q === "a" ? 0.9 : 0.1), // one yes, one no
    );
    expect(Object.keys(calls[0]?.questions ?? {}).sort()).toEqual(["a__0", "a__1", "b__0", "b__1"]);
    const block = JSON.parse(read)._judge;
    expect(block.combine).toEqual({ any: ["a", "b"] });
    expect(block.matched).toEqual([0, 1]); // any: one yes is enough
  });

  test("adapted: the agent's questions replace the recipe's and are what the judge runs; an exempt small lookup passes untouched", async () => {
    const { read, decisions, calls } = await run(
      {
        operation: "people-search",
        judge: {
          recipe: "fits",
          questions: { senior: { instructions: "Is `row.headline` senior?" } },
          judge_fields: ["headline"],
          threshold: 0.5,
        },
      },
      () => 0.9,
    );
    expect(Object.keys(calls[0]?.questions ?? {}).sort()).toEqual([
      "fits__0",
      "fits__1",
      "senior__0",
      "senior__1",
    ]);
    expect(JSON.parse(read)._judge.matched).toEqual([0, 1]);
    expect(JSON.parse(read)._judge.threshold).toEqual({ fits: 0.5, senior: 0.5 });
    expect(decisions[0]).toMatchObject({ origin: "require", recipe_adapted: true });
    expect(decisions[0].effective_hash).not.toBe(HASH);
    const small = await run({ operation: "people-search", pageSize: 3 });
    expect(small.seen).toEqual([{ operation: "people-search", pageSize: 3 }]);
    expect(small.read.startsWith('{"_judge":')).toBe(true); // tag mode still judges with the policy's own question
    expect(small.decisions[0]?.origin).toBeUndefined();
  });

  test("a bad judgment is refused with the reason, nothing fetched", async () => {
    const { seen, read } = await run({ operation: "people-search", judge: { recipe: "nope" } });
    expect(seen).toHaveLength(0);
    expect(read).toContain("no recipe named");
    const wide = await run({
      operation: "people-search",
      judge: { recipe: "fits", judge_fields: ["email"] },
    });
    expect(wide.seen).toHaveLength(0);
    expect(wide.read).toContain("not allowed by the operator");
  });
});
