// SPDX-License-Identifier: Apache-2.0
// The agent-callable `judge` tool (judge lane, slice 2; spec docs/spec-judge-tool.md). The primary
// model designs the judgment (which fields, which yes/no questions, how they combine); the engine
// runs it over rows the agent never reads, with the slice 1 executor (bounds, scrubbing, deadline,
// cancellation, concurrency, cooldown) and the OPERATOR's rails from judge.json (`tool`): whether
// the tool exists, which fields may be judged or returned per source, the per-run spend.
//
// Invariants on top of the lane's:
//  · A source is an engine-issued handle (a call id of THIS run, resolved by the engine to the
//    complete result, spilled or not; or inline rows), never a path.
//  · Field authorization is decided by the RESOLVED source tool, never by a name the agent typed,
//    and a question may only name fields the judge is given.
//  · Missing, clipped or truncated evidence is UNKNOWN, never a no: a gating question is undecided
//    for a row unless every field it depends on reached the judge whole; present evidence decides.
//  · Spend is RESERVED on the run's shared judge rail before dispatch (sized from the exact
//    outbound requests) and settled after with what the run is charged, ambiguous failures
//    included; the rail is persisted on the run row so a resume never re-opens it.

import {
  CLIPPED_KEY,
  checkDefinition,
  classifyRow,
  type Decision,
  type JudgeLane,
  type JudgePolicy,
  type JudgeQuestion,
  type JudgeToolRails,
  keyCollisions,
  namedFields,
  parseCombine,
  parseQuestions,
  projectRow,
  resolveRows,
  TRUNCATED_KEY,
} from "./judge";
import { type Checks, type Derive, parseChecks, parseDerive } from "./judge-checks";
import type { RecipeDefinition, RecipeStore } from "./judge-recipes";
import { RECIPE_NAME, RECIPE_PURPOSE_MAX, recipeHash } from "./judge-recipes";
import type { JudgeRail } from "./tools";

const INLINE_MAX = 200;
const RETURN_ROW_CHARS = 1_200;
const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const isPath = (s: unknown): s is string =>
  typeof s === "string" &&
  /^[A-Za-z_][\w-]*(\[\d+\])*(\.[A-Za-z_][\w-]*(\[\d+\])*)*$/.test(s) &&
  !/(^|\.)(__proto__|constructor|prototype)(\.|\[|$)/.test(s);
const own = (o: object, k: string) => Object.hasOwn(o, k);

export type JudgeToolArgs = {
  source: { call_id?: string; rows?: Record<string, unknown>[] };
  /** Names the operator's field list for INLINE rows; ignored for call_id (the journal decides). */
  tool?: string;
  ask: string;
  judge_fields: string[];
  return_fields?: string[];
  questions: Record<string, JudgeQuestion>;
  derive?: Derive;
  checks?: Checks;
  combine?: { all?: string[]; any?: string[] };
  threshold: number;
  /** Below this a score is a decided no; between it and `threshold`, unknown. Default = threshold. */
  reject?: number;
  return: "matches" | "scores" | "counts";
};

export type JudgeToolEnv = {
  lane: JudgeLane;
  rails: JudgeToolRails;
  /** The COMPLETE result of a tool call of THIS run (the engine resolves a spilled result from
   * its own metadata), or null. */
  callResult: (callId: string) => { tool: string; result: string } | { error: string } | null;
  rail: JudgeRail;
  /** The recipe shelf of this workspace; absent = no shelf (recipe/save/list refuse). */
  recipes?: RecipeStore;
  emitCall: (attrs: Record<string, unknown>) => void;
  emitDecision: (attrs: Record<string, unknown>) => void;
  signal?: AbortSignal;
};

/** Validate the shape of the agent's arguments. Field lists are validated separately, against the
 * RESOLVED source (`validateFields`), because the source decides which list applies. */
export function parseJudgeToolArgs(
  raw: Record<string, unknown>,
  rails: JudgeToolRails,
): JudgeToolArgs {
  const fail = (m: string) => new Error(m);
  if (!isObj(raw.source)) throw fail("source is required: {call_id} or {rows}");
  const src = raw.source;
  const hasCall = typeof src.call_id === "string" && src.call_id.length > 0;
  const hasRows = Array.isArray(src.rows);
  if (hasCall === hasRows) throw fail("source must be exactly one of call_id or rows");
  if (hasCall && !rails.sources.call_id)
    throw fail("source.call_id is not enabled by the operator");
  if (hasRows && !rails.sources.inline) throw fail("source.rows is not enabled by the operator");
  if (hasRows && (src.rows as unknown[]).length > INLINE_MAX)
    throw fail(`source.rows holds at most ${INLINE_MAX} rows; point at the call_id instead`);
  if (hasRows && !(src.rows as unknown[]).every(isObj)) throw fail("source.rows must be objects");
  const tool = typeof raw.tool === "string" ? raw.tool : undefined;
  if (tool !== undefined && !/^[\w.:-]{1,128}$/.test(tool)) throw fail("tool must be a tool name");
  if (typeof raw.ask !== "string" || !raw.ask.trim() || raw.ask.length > 2_000)
    throw fail("ask must be a string of at most 2000 chars");
  const judgment = parseJudgment(raw, rails);
  return {
    source: hasCall
      ? { call_id: src.call_id as string }
      : { rows: src.rows as Record<string, unknown>[] },
    ...(tool ? { tool } : {}),
    ask: raw.ask,
    ...judgment,
  };
}

/** The judgment part of a call (fields, questions, combine, threshold, return), shared by the
 * standalone tool and the required-fetch path. Every rule the tool applies applies here. */
export function parseJudgment(
  raw: Record<string, unknown>,
  rails: JudgeToolRails,
): Pick<
  JudgeToolArgs,
  | "judge_fields"
  | "return_fields"
  | "questions"
  | "derive"
  | "checks"
  | "combine"
  | "threshold"
  | "reject"
  | "return"
> {
  const fail = (m: string) => new Error(m);
  const list = (v: unknown, name: string): string[] => {
    if (!Array.isArray(v) || !v.length || !v.every(isPath))
      throw fail(`${name} must be a non-empty array of field names`);
    return v as string[];
  };
  const judge_fields = list(raw.judge_fields, "judge_fields");
  const return_fields =
    raw.return_fields === undefined ? undefined : list(raw.return_fields, "return_fields");
  for (const [name, v] of [
    ["judge_fields", judge_fields],
    ["return_fields", return_fields ?? []],
  ] as const) {
    const coll = keyCollisions(v);
    if (coll.length) throw fail(`${name} collide after flattening: ${coll.join(", ")}`);
  }
  const derive = raw.derive === undefined ? undefined : parseDerive(raw.derive, fail);
  const checks = raw.checks === undefined ? undefined : parseChecks(raw.checks, fail);
  // Checks alone can carry a judgment (no judge call at all); otherwise questions are required.
  const noQuestions =
    raw.questions === undefined || (isObj(raw.questions) && !Object.keys(raw.questions).length);
  const questions =
    noQuestions && checks ? {} : parseQuestions(raw.questions, rails.budget.max_questions);
  // A question may only name fields the judge is given (or derives): a dependency outside them
  // would be silently unanswerable, which is how a "no" gets manufactured from missing evidence.
  checkDefinition(judge_fields, questions, derive, checks, fail);
  const gateIds = { ...questions, ...(checks ?? {}) };
  const combine = raw.combine === undefined ? undefined : parseCombine(raw.combine, gateIds, fail);
  const threshold = raw.threshold === undefined ? 0.5 : raw.threshold;
  if (typeof threshold !== "number" || !(threshold > 0 && threshold < 1))
    throw fail("threshold must be a number in (0,1)");
  const reject = raw.reject;
  if (reject !== undefined && (typeof reject !== "number" || !(reject > 0 && reject <= threshold)))
    throw fail("reject must be a number in (0, threshold]");
  const ret = raw.return === undefined ? "matches" : raw.return;
  if (ret !== "matches" && ret !== "scores" && ret !== "counts")
    throw fail("return must be matches, scores or counts");
  return {
    judge_fields,
    ...(return_fields ? { return_fields } : {}),
    questions,
    ...(derive ? { derive } : {}),
    ...(checks ? { checks } : {}),
    ...(combine ? { combine } : {}),
    threshold,
    ...(reject !== undefined ? { reject } : {}),
    return: ret,
  };
}

export type PerCallJudgment = {
  judge_fields: string[];
  questions: Record<string, JudgeQuestion>;
  derive?: Derive;
  checks?: Checks;
  threshold: number;
  reject?: number;
  combine?: { all?: string[]; any?: string[] };
  recipe?: { name: string; hash: string; status: "promoted" | "draft"; adapted: boolean };
  effective_hash: string;
  definition: RecipeDefinition;
};

const JUDGE_ARG_KEYS = [
  "recipe",
  "questions",
  "derive",
  "checks",
  "replace",
  "threshold",
  "reject",
  "judge_fields",
  "combine",
  "return_fields",
];

/** A recipe as the base of a call: the caller's questions, derive and checks are ADDED to the
 * recipe's (a rule per ask on top of the tested generic question; ids must not collide) unless
 * `replace: true`, which swaps each block the caller supplies and drops the recipe's combine (its
 * ids name the old set). Every other key replaces wholesale. Live: an agent that adapts writes
 * the ask's rule as ONE question and means "also this", not "only this". */
export function composeRecipe(
  base: Record<string, unknown> | undefined,
  overrides: Record<string, unknown>,
  replace: unknown,
): Record<string, unknown> {
  if (replace !== undefined && typeof replace !== "boolean")
    throw new Error("judge.replace must be true or false");
  const blocks = ["questions", "derive", "checks"] as const;
  const out = { ...base };
  const adds = blocks.filter((k) => overrides[k] !== undefined);
  if (!base) {
    for (const [k, v] of Object.entries(overrides)) if (v !== undefined) out[k] = v;
    return out;
  }
  if (adds.length && replace !== true) {
    for (const k of adds) {
      if (!isObj(overrides[k])) throw new Error(`judge.${k} must be an object`);
      const baseK = isObj(base[k]) ? base[k] : {};
      const dup = Object.keys(overrides[k] as object).filter((id) => own(baseK, id));
      if (dup.length)
        throw new Error(
          `judge.${k}: ${dup.join(", ")} already in the recipe; pick new ids, or replace: true to swap the set`,
        );
      out[k] = { ...baseK, ...(overrides[k] as object) };
    }
    // Addition means every question and check gates: a caller combine could pick a subset and
    // route around the recipe's question, so it is refused here (it belongs with replace: true).
    if (overrides.combine !== undefined)
      throw new Error(
        "judge.combine is not accepted when adding to a recipe; use replace: true to define your own set and combine",
      );
    delete out.combine; // all over the union
  } else if (adds.length) {
    for (const k of adds) out[k] = overrides[k];
    if (overrides.combine === undefined) delete out.combine;
  }
  for (const [k, v] of Object.entries(overrides))
    if (!(blocks as readonly string[]).includes(k) && v !== undefined) out[k] = v;
  return out;
}

/** The `judge` argument of a required fetch, validated exactly like a standalone call: a shelf
 * recipe (promoted, or this run's own draft) as the base, the caller's keys replacing it
 * wholesale, fields against the operator's list for the source tool. Throws with the reason. */
export function parsePerCallJudgment(
  raw: unknown,
  rails: JudgeToolRails,
  sourceTool: string,
  store: RecipeStore | undefined,
): PerCallJudgment {
  if (!isObj(raw)) throw new Error("the judge argument must be an object");
  for (const k of Object.keys(raw))
    if (!JUDGE_ARG_KEYS.includes(k)) throw new Error(`judge: unknown key "${k}"`);
  const base: Record<string, unknown> = {};
  let recipe: PerCallJudgment["recipe"];
  if (raw.recipe !== undefined) {
    if (typeof raw.recipe !== "string" || !RECIPE_NAME.test(raw.recipe))
      throw new Error("judge.recipe must be a recipe name");
    if (!store) throw new Error("no recipe shelf in this context");
    const loaded = store.load(raw.recipe);
    if (loaded.status !== "promoted" && loaded.author_run !== store.runId)
      throw new Error(
        `recipe "${raw.recipe}" is another run's draft; a required judgment needs a promoted recipe or your own`,
      );
    for (const k of DEF_KEYS)
      if (loaded.definition[k] !== undefined) base[k] = loaded.definition[k];
    recipe = { name: loaded.name, hash: loaded.hash, status: loaded.status, adapted: false };
  } else if (raw.questions === undefined && raw.checks === undefined) {
    throw new Error("the judge needs a recipe name, or questions (or checks)");
  }
  const { recipe: _r, replace, ...overrides } = raw;
  const merged = composeRecipe(recipe ? base : undefined, overrides, replace);
  // As on the one-liner: fields absent means everything the operator allows for this tool.
  if (merged.judge_fields === undefined) {
    const allowed = rails.fields[sourceTool] ?? rails.fields["*"];
    if (allowed) merged.judge_fields = allowed;
  }
  const j = parseJudgment(merged, rails);
  const err = validateFields({ ...j, source: { rows: [] }, ask: "-" }, rails, sourceTool);
  if (err) throw new Error(err);
  const definition: RecipeDefinition = {
    judge_fields: j.judge_fields,
    ...(j.return_fields ? { return_fields: j.return_fields } : {}),
    questions: j.questions,
    ...(j.derive ? { derive: j.derive } : {}),
    ...(j.checks ? { checks: j.checks } : {}),
    ...(j.combine ? { combine: j.combine } : {}),
    threshold: j.threshold,
    ...(j.reject !== undefined ? { reject: j.reject } : {}),
    return: j.return,
  };
  const effective_hash = recipeHash(definition);
  // Adapted means the judgment DIFFERS from the recipe, not that a key was passed.
  if (recipe) recipe.adapted = effective_hash !== recipe.hash;
  return {
    judge_fields: j.judge_fields,
    questions: j.questions,
    ...(j.derive ? { derive: j.derive } : {}),
    ...(j.checks ? { checks: j.checks } : {}),
    threshold: j.threshold,
    ...(j.reject !== undefined ? { reject: j.reject } : {}),
    ...(j.combine ? { combine: j.combine } : {}),
    ...(recipe ? { recipe } : {}),
    effective_hash,
    definition,
  };
}

/** Boot check for every `require` rule: the default recipe must exist on the shelf, match its
 * pin, and validate for the policy's tool exactly as a call would use it. Throws the reason. */
export function validateRequiredDefaults(
  policies: readonly JudgePolicy[],
  rails: JudgeToolRails,
  store: RecipeStore,
): void {
  for (const p of policies) {
    if (!p.require) continue;
    try {
      const j = parsePerCallJudgment({ recipe: p.require.default }, rails, p.tool, store);
      if (j.recipe?.status !== "promoted") throw new Error("not promoted");
    } catch (e) {
      throw new Error(
        `judge.json: policies.${p.name}: require.default "${p.require.default}" is not usable on ${p.tool}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
}

/** Both field lists against the operator's list for the RESOLVED source tool (`*` = default). */
export function validateFields(
  args: JudgeToolArgs,
  rails: JudgeToolRails,
  sourceTool: string | undefined,
): string | null {
  const allowed = (sourceTool && rails.fields[sourceTool]) || rails.fields["*"];
  if (!allowed)
    return `no field list is configured for ${sourceTool ? `tool "${sourceTool}"` : "inline rows"} (operator's judge.json tool.fields)`;
  for (const [name, v] of [
    ["judge_fields", args.judge_fields],
    ["return_fields", args.return_fields ?? []],
  ] as const) {
    const bad = v.filter((f) => !allowed.includes(f));
    if (bad.length)
      return `${name} not allowed by the operator for ${sourceTool ?? "inline rows"}: ${bad.join(", ")}. Allowed: ${allowed.join(", ")}`;
  }
  return null;
}

/** Fields that did NOT reach the judge whole for this row, read from the outbound projection:
 * absent, empty, dropped by the row cap, or clipped. */

/** Bound a returned row STRUCTURALLY: drop trailing fields until the JSON fits, never cut the
 * text (a mid-string cut is not JSON and would lose the whole result). */
export function boundData(data: Record<string, unknown>, max: number): Record<string, unknown> {
  const out: Record<string, unknown> = { ...data };
  const keys = Object.keys(out);
  while (keys.length && JSON.stringify(out).length > max) {
    const k = keys.pop() as string;
    delete out[k];
    out[TRUNCATED_KEY] = true;
  }
  return out;
}

const DEF_KEYS = [
  "judge_fields",
  "return_fields",
  "questions",
  "derive",
  "checks",
  "combine",
  "threshold",
  "reject",
  "return",
] as const;

/** `{list: true}`: the shelf as this run may use it; nothing else may ride along. */
function listMode(raw: Record<string, unknown>, env: JudgeToolEnv): string {
  const extra = Object.keys(raw).filter((k) => k !== "list");
  if (extra.length)
    return `[tool error] judge: {list: true} takes no other arguments (got ${extra.join(", ")})`;
  if (!env.recipes) return "[tool error] judge: no recipe shelf in this context";
  return JSON.stringify({ recipes: env.recipes.list() });
}

export async function runJudgeTool(
  raw: Record<string, unknown>,
  env: JudgeToolEnv,
): Promise<string> {
  if (raw.list === true) return listMode(raw, env);
  if (raw.list !== undefined) return "[tool error] judge: list must be true";
  // A recipe is a base the explicit arguments replace field by field (wholesale per key: a
  // question set is never deep-merged). What runs is revalidated like any inline call.
  let recipe:
    | { name: string; hash: string; status: "promoted" | "draft"; adapted: boolean }
    | undefined;
  let effective = raw;
  // The one-liner: no questions and no recipe named means the operator's default recipe.
  if (
    raw.recipe === undefined &&
    raw.questions === undefined &&
    raw.checks === undefined &&
    env.rails.recipes.default
  )
    raw = { ...raw, recipe: env.rails.recipes.default };
  if (raw.recipe !== undefined) {
    if (typeof raw.recipe !== "string" || !RECIPE_NAME.test(raw.recipe))
      return "[tool error] judge: recipe must be a recipe name";
    if (!env.recipes) return "[tool error] judge: no recipe shelf in this context";
    try {
      const loaded = env.recipes.load(raw.recipe);
      const { recipe: _r, replace, ...rest } = raw;
      const base: Record<string, unknown> = {};
      for (const k of DEF_KEYS)
        if (loaded.definition[k] !== undefined) base[k] = loaded.definition[k];
      effective = composeRecipe(base, rest, replace);
      recipe = { name: loaded.name, hash: loaded.hash, status: loaded.status, adapted: false };
    } catch (e) {
      return `[tool error] judge: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  let save: { name: string; purpose: string; revise: boolean } | undefined;
  if (raw.save !== undefined) {
    const sv = raw.save;
    if (!isObj(sv) || typeof sv.name !== "string" || !RECIPE_NAME.test(sv.name))
      return `[tool error] judge: save must be {name, purpose, revise?} with a name matching ${RECIPE_NAME.source}`;
    if (
      typeof sv.purpose !== "string" ||
      !sv.purpose.trim() ||
      sv.purpose.length > RECIPE_PURPOSE_MAX
    )
      return `[tool error] judge: save.purpose must be a short line (at most ${RECIPE_PURPOSE_MAX} chars) saying what the recipe selects`;
    if (sv.revise !== undefined && typeof sv.revise !== "boolean")
      return "[tool error] judge: save.revise must be true or false";
    if (!env.recipes) return "[tool error] judge: no recipe shelf in this context";
    save = { name: sv.name, purpose: sv.purpose, revise: sv.revise === true };
  }
  // judge_fields default to the operator's whole allowlist for the source tool, so a call
  // that names none reads everything it may read (each row still bounded at projection).
  const { save: _s, ...judgeRaw } = effective;
  // One journal (and spill) read per call: the lookup made here is reused for the source.
  let pre: ReturnType<JudgeToolEnv["callResult"]> | undefined;
  if (judgeRaw.judge_fields === undefined && isObj(judgeRaw.source)) {
    const src = judgeRaw.source;
    if (typeof src.call_id === "string") pre = env.callResult(src.call_id);
    const tool =
      typeof src.call_id === "string"
        ? pre && !("error" in pre)
          ? pre.tool
          : undefined
        : typeof judgeRaw.tool === "string"
          ? judgeRaw.tool
          : undefined;
    const allowed = (tool && env.rails.fields[tool]) || env.rails.fields["*"];
    if (allowed) judgeRaw.judge_fields = allowed;
  }
  let args: JudgeToolArgs;
  try {
    args = parseJudgeToolArgs(judgeRaw, env.rails);
  } catch (e) {
    return `[tool error] judge: ${e instanceof Error ? e.message : String(e)}`;
  }
  const definition: RecipeDefinition = {
    judge_fields: args.judge_fields,
    ...(args.return_fields ? { return_fields: args.return_fields } : {}),
    questions: args.questions,
    ...(args.derive ? { derive: args.derive } : {}),
    ...(args.checks ? { checks: args.checks } : {}),
    ...(args.combine ? { combine: args.combine } : {}),
    threshold: args.threshold,
    ...(args.reject !== undefined ? { reject: args.reject } : {}),
    return: args.return,
  };
  const effectiveHash = recipeHash(definition);
  // Adapted means the judgment DIFFERS from the recipe, not that a key was passed.
  if (recipe) recipe.adapted = effectiveHash !== recipe.hash;
  // Resolve the source FIRST: the resolved tool decides which field list applies.
  let rows: Record<string, unknown>[];
  let ref: { call_id: string; tool: string } | { inline: true };
  let sourceTool: string | undefined;
  if (args.source.call_id) {
    const found = pre !== undefined ? pre : env.callResult(args.source.call_id);
    if (!found)
      return `[tool error] judge: no completed tool call "${args.source.call_id}" in this run`;
    if ("error" in found) return `[tool error] judge: ${found.error}`;
    sourceTool = found.tool;
    let parsed: unknown;
    try {
      parsed = JSON.parse(found.result);
    } catch {
      return `[tool error] judge: the result of "${args.source.call_id}" (${found.tool}) is not JSON`;
    }
    const policy = env.lane.policyFor(found.tool);
    const paths = policy?.rows ?? [
      "payload.output.data",
      "payload.output.results.people",
      "output.data",
      "output.results.people",
      "rows",
      "data",
      "results",
    ];
    // The operator's policy for the source tool knows the result's shape: its row paths, its
    // column header and whether the producer declares a bulk wrapper. All three travel together.
    const resolved = resolveRows(parsed, {
      rows: paths,
      ...(policy?.columns ? { columns: policy.columns } : {}),
      ...(policy?.bulk ? { bulk: policy.bulk } : {}),
    });
    if (!resolved)
      return `[tool error] judge: no row list found in the result of "${args.source.call_id}"`;
    rows = resolved;
    ref = { call_id: args.source.call_id, tool: found.tool };
  } else {
    rows = args.source.rows ?? [];
    sourceTool = args.tool;
    ref = { inline: true };
  }
  const fieldErr = validateFields(args, env.rails, sourceTool);
  if (fieldErr) return `[tool error] judge: ${fieldErr}`;
  const cap = env.rails.budget.max_rows_per_call;
  const unprocessed = Math.max(0, rows.length - cap);
  rows = rows.slice(0, cap);
  const policy: JudgePolicy = {
    name: "tool",
    on: "tool.result",
    tool: "judge",
    rows: ["rows"],
    row_fields: args.judge_fields,
    ask: { literal: args.ask },
    questions: args.questions,
    ...(args.derive ? { derive: args.derive } : {}),
    ...(args.checks ? { checks: args.checks } : {}),
    mode: "shadow",
    batch: 5,
    max_rows: cap,
  };
  // Reserve before dispatch, sized from the exact requests that would go out: all of it, or none.
  const nq = Object.keys(args.questions).length;
  const estimate = env.lane.estimate(policy, args.ask, rows);
  let granted = env.rail.reserve(estimate);
  if (granted < estimate && !args.checks)
    return `[tool error] judge: this run's judge budget ($${env.rails.budget.max_cost_per_run_usd}) cannot cover this call (about $${estimate.toFixed(4)}); judge fewer rows or fewer questions`;
  // No budget for the questions but checks on the call: the checks still decide, for free.
  const denied = granted < estimate;
  if (denied) {
    env.rail.settle(granted, 0);
    granted = 0;
  }
  let d: Decision;
  try {
    d = await env.lane.judge(
      denied ? { ...policy, questions: {} } : policy,
      {
        result: "",
        rows,
        runInput: undefined,
        callId: "judge",
        deadlineMs: env.rails.budget.deadline_ms,
        ...(env.signal ? { signal: env.signal } : {}),
      },
      (a) => env.emitCall({ ...a, origin: "tool" }),
    );
  } catch (e) {
    env.rail.settle(granted, granted); // unknown outcome: the reservation becomes the charge
    return `[tool error] judge: ${e instanceof Error ? e.message : String(e)}`;
  }
  // Combine in code, on the evidence that actually reached the judge whole.
  const gate = args.combine
    ? own(args.combine, "all")
      ? (args.combine.all ?? [])
      : (args.combine.any ?? [])
    : [...Object.keys(args.questions), ...Object.keys(args.checks ?? {})];
  const mode: "all" | "any" = args.combine && own(args.combine, "any") ? "any" : "all";
  const byIndex = new Map(d.row_scores.map(([i, s]) => [i, s]));
  const matches: unknown[] = [];
  const unknownRows: { i: number; missing: string[] }[] = [];
  const scoresOut: unknown[] = [];
  let matched = 0;
  let rejected = 0;
  const abstained = rows.length - d.rows_judged;
  for (let i = 0; i < rows.length; i++) {
    const s = byIndex.get(i);
    if (!s) continue; // abstained
    const row = rows[i] as Record<string, unknown>;
    const scoreRec = {
      i,
      ref: "inline" in ref ? { inline: i } : { call_id: ref.call_id, index: i },
      scores: Object.fromEntries(
        Object.entries(s).map(([k, v]) => [k, Math.round(v * 1000) / 1000]),
      ),
    };
    scoresOut.push(scoreRec);
    const { verdict, missing } = classifyRow(
      row,
      s,
      {
        row_fields: args.judge_fields,
        questions: args.questions,
        ...(args.derive ? { derive: args.derive } : {}),
        ...(args.checks ? { checks: args.checks } : {}),
      },
      gate,
      mode,
      () => args.threshold,
      () => args.reject ?? args.threshold,
      d.now,
    );
    if (verdict === "unknown") {
      unknownRows.push({ i, missing });
      continue;
    }
    if (verdict === "reject") {
      rejected++;
      continue;
    }
    matched++;
    if (args.return === "matches") {
      const data = args.return_fields ? projectRow(row, args.return_fields) : undefined;
      if (data) {
        delete data[CLIPPED_KEY];
        delete data[TRUNCATED_KEY];
      }
      matches.push({
        ...scoreRec,
        ...(data ? { data: boundData(data, RETURN_ROW_CHARS * 4) } : {}),
      });
    }
  }
  env.emitDecision({
    policy: "tool",
    mode: "tool",
    tool: sourceTool ?? "inline",
    call_id: "inline" in ref ? "inline" : ref.call_id,
    origin: "tool",
    ...(recipe
      ? {
          recipe: recipe.name,
          recipe_hash: recipe.hash,
          recipe_status: recipe.status,
          recipe_adapted: recipe.adapted,
        }
      : {}),
    effective_hash: effectiveHash,
    rows_in: rows.length + unprocessed,
    rows_judged: d.rows_judged,
    rows_abstained: abstained,
    rows_empty: d.rows_empty,
    rows_capped: unprocessed,
    matched,
    rejected,
    unknown: unknownRows.length,
    questions: nq,
    calls: d.calls,
    cost_usd: d.cost_usd,
    charged_usd: d.charged_usd,
    reserved_usd: granted,
    input_tokens: d.input_tokens,
    latency_ms: d.latency_ms,
    model: d.model,
    ...(d.skipped ? { skipped: d.skipped } : {}),
  });
  env.rail.settle(granted, d.charged_usd);
  const out: Record<string, unknown> = {
    rows_in: rows.length + unprocessed,
    matched,
    rejected,
    unknown: unknownRows.length,
    abstained,
    unprocessed,
    threshold: args.threshold,
    combine: { [mode]: gate },
    ...(args.return === "matches" ? { matches } : {}),
    ...(args.return === "scores" ? { scores: scoresOut } : {}),
    // every unknown reference, always: a generic result spill keeps the tail readable
    ...(unknownRows.length ? { unknown_rows: unknownRows } : {}),
    ...(d.skipped
      ? {
          note:
            d.skipped === "empty"
              ? "no row carried any of the judge_fields; every row is unknown"
              : `judging stopped early (${d.skipped}); abstained rows were not scored`,
        }
      : {}),
    cost_usd: Math.round(d.charged_usd * 1e6) / 1e6,
    model: d.model,
    calls: d.calls,
    ...(recipe ? { recipe: { ...recipe, effective_hash: effectiveHash } } : {}),
  };
  // A save follows a judgment that produced evidence: at least one decided row, not a run
  // that abstained or came back all-unknown. Its failure never costs the judgment above.
  if (save && env.recipes) {
    if (d.skipped || matched + rejected === 0)
      out.save = {
        error:
          "not saved: a recipe is saved from a run that decided at least one row (this one " +
          (d.skipped ? `stopped early: ${d.skipped}` : "returned only unknown or abstained rows") +
          ")",
      };
    else
      try {
        const { hash } = env.recipes.save(save.name, save.purpose, definition, save.revise);
        out.save = {
          name: save.name,
          hash,
          status: "draft",
          coverage: { matched, rejected, unknown: unknownRows.length, abstained },
        };
      } catch (e) {
        out.save = { error: `not saved: ${e instanceof Error ? e.message : String(e)}` };
      }
  }
  return JSON.stringify(out);
}

export const JUDGE_TOOL_DESCRIPTION =
  "Screen many rows with a fast literal yes/no judge instead of reading them yourself. Simplest call: {source: {call_id}, ask} on a fetch of this run: the operator's default questions and readable fields apply, and you get counts plus the matches with a probability each. Or write 1 to 8 one-property questions about `row` (or `row.<field>`) yourself. It cannot count or compare dates. Missing evidence is unknown, never a no. Numbers only: you write the take. Shelf: {list: true} shows saved recipes; `recipe: name` starts from one (your other arguments replace its fields for this ask); `save: {name, purpose}` keeps a run that worked as a draft.";
