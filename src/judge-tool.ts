// SPDX-License-Identifier: Apache-2.0
// The agent-callable `judge` tool (judge lane, slice 2; spec docs/spec-judge-tool.md). The primary
// model designs the judgment (which fields, which yes/no questions, how they combine); the engine
// runs it over rows the agent never reads, with the slice 1 executor (bounds, scrubbing, deadline,
// cancellation, concurrency, cooldown) and the OPERATOR's rails from judge.json (`tool`): whether
// the tool exists, which fields may be judged or returned per source, the per-run spend.
//
// Two invariants on top of the lane's: a source is an engine-issued handle (a call id of THIS run,
// or inline rows), never a path; and missing evidence is UNKNOWN, never a no (a gating question
// over a field a row does not carry makes that row `unknown`, returned in its own list).

import {
  type Decision,
  getPath,
  type JudgeLane,
  type JudgePolicy,
  type JudgeQuestion,
  type JudgeToolRails,
  parseQuestions,
  projectRow,
  resolveRows,
} from "./judge";

const INLINE_MAX = 200;
const RETURN_ROW_CHARS = 1_200;

export type JudgeToolArgs = {
  source: { call_id?: string; rows?: unknown };
  /** Which tool produced the rows (names the operator's field list); required with call_id. */
  tool?: string;
  ask: string;
  judge_fields: string[];
  return_fields?: string[];
  questions: Record<string, JudgeQuestion>;
  combine?: { all?: string[]; any?: string[] };
  threshold: number;
  return: "matches" | "scores" | "counts";
};

export type JudgeToolEnv = {
  lane: JudgeLane;
  rails: JudgeToolRails;
  /** The journaled result of a tool call of THIS run, or null. */
  callResult: (callId: string) => { tool: string; result: string } | null;
  /** Dollars this run has already spent on the judge (tool + shadow). */
  spentUsd: () => number;
  charge: (usd: number) => void;
  emitCall: (attrs: Record<string, unknown>) => void;
  emitDecision: (attrs: Record<string, unknown>) => void;
  signal?: AbortSignal;
  runInput?: string;
};

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const isPath = (s: unknown): s is string =>
  typeof s === "string" &&
  /^[A-Za-z_][\w-]*(\[\d+\])*(\.[A-Za-z_][\w-]*(\[\d+\])*)*$/.test(s) &&
  !/(^|\.)(__proto__|constructor|prototype)(\.|\[|$)/.test(s);

/** Validate the agent's arguments against the rails. Throws a plain-English message the agent can
 * act on (it becomes the tool error). */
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
  if (typeof raw.ask !== "string" || !raw.ask.trim() || raw.ask.length > 2_000)
    throw fail("ask must be a string of at most 2000 chars");
  const allowed = (tool && rails.fields[tool]) || rails.fields["*"];
  if (!allowed)
    throw fail(
      `no field list is configured for ${tool ? `tool "${tool}"` : "this source"} (operator's judge.json tool.fields)`,
    );
  const fieldList = (v: unknown, name: string): string[] => {
    if (!Array.isArray(v) || !v.length || !v.every(isPath))
      throw fail(`${name} must be a non-empty array of field names`);
    const bad = (v as string[]).filter((f) => !allowed.includes(f));
    if (bad.length)
      throw fail(
        `${name} not allowed by the operator: ${bad.join(", ")}. Allowed: ${allowed.join(", ")}`,
      );
    return v as string[];
  };
  const judge_fields = fieldList(raw.judge_fields, "judge_fields");
  const return_fields =
    raw.return_fields === undefined ? undefined : fieldList(raw.return_fields, "return_fields");
  const questions = parseQuestions(raw.questions, rails.budget.max_questions);
  let combine: JudgeToolArgs["combine"];
  if (raw.combine !== undefined) {
    if (!isObj(raw.combine) || "all" in raw.combine === "any" in raw.combine)
      throw fail('combine must be {"all": [...]} or {"any": [...]}');
    const key = "all" in raw.combine ? "all" : "any";
    const ids = raw.combine[key];
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      !ids.every((q) => typeof q === "string" && q in questions)
    )
      throw fail(`combine.${key} must list known question ids`);
    if (new Set(ids).size !== ids.length) throw fail(`combine.${key} lists a question twice`);
    combine = { [key]: ids as string[] };
  }
  const threshold = raw.threshold === undefined ? 0.5 : raw.threshold;
  if (typeof threshold !== "number" || !(threshold > 0 && threshold < 1))
    throw fail("threshold must be a number in (0,1)");
  const ret = raw.return === undefined ? "matches" : raw.return;
  if (ret !== "matches" && ret !== "scores" && ret !== "counts")
    throw fail("return must be matches, scores or counts");
  return {
    source: hasCall ? { call_id: src.call_id as string } : { rows: src.rows },
    ...(tool ? { tool } : {}),
    ask: raw.ask,
    judge_fields,
    ...(return_fields ? { return_fields } : {}),
    questions,
    ...(combine ? { combine } : {}),
    threshold,
    return: ret,
  };
}

/** Fields a row does not carry (undefined or null) among a list. */
function missingOf(row: Record<string, unknown>, fields: string[]): string[] {
  return fields.filter((f) => {
    const v = getPath(row, f);
    return v === undefined || v === null || (Array.isArray(v) && v.length === 0) || v === "";
  });
}

/** The fields a question mentions by name (`row.<field>`); a question that names none is read as
 * depending on every judged field. */
function fieldsOfQuestion(q: JudgeQuestion, judged: string[]): string[] {
  const named = [...q.instructions.matchAll(/`row\.([A-Za-z_][\w.-]*)`/g)].map((m) => m[1] ?? "");
  const known = named.filter((n) => judged.includes(n));
  return known.length ? known : judged;
}

export async function runJudgeTool(
  raw: Record<string, unknown>,
  env: JudgeToolEnv,
): Promise<string> {
  let args: JudgeToolArgs;
  try {
    args = parseJudgeToolArgs(raw, env.rails);
  } catch (e) {
    return `[tool error] judge: ${e instanceof Error ? e.message : String(e)}`;
  }
  const left = env.rails.budget.max_cost_per_run_usd - env.spentUsd();
  if (left <= 0)
    return `[tool error] judge: this run's judge budget ($${env.rails.budget.max_cost_per_run_usd}) is spent`;
  // Resolve the rows
  let rows: Record<string, unknown>[];
  let ref: { call_id: string; tool: string } | { inline: true };
  if (args.source.call_id) {
    const found = env.callResult(args.source.call_id);
    if (!found) return `[tool error] judge: no tool call "${args.source.call_id}" in this run`;
    if (args.tool && args.tool !== found.tool)
      return `[tool error] judge: call "${args.source.call_id}" was ${found.tool}, not ${args.tool}`;
    const allowedFor = env.rails.fields[found.tool] || env.rails.fields["*"];
    if (!allowedFor) return `[tool error] judge: the operator has no field list for ${found.tool}`;
    let parsed: unknown;
    try {
      parsed = JSON.parse(found.result);
    } catch {
      return `[tool error] judge: the result of "${args.source.call_id}" is not JSON`;
    }
    // Rows live wherever the operator's shadow policy for that tool says, else the common roots.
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
    const resolved = resolveRows(parsed, {
      rows: paths,
      ...(policy?.columns ? { columns: policy.columns } : {}),
    });
    if (!resolved)
      return `[tool error] judge: no row list found in the result of "${args.source.call_id}"`;
    rows = resolved;
    ref = { call_id: args.source.call_id, tool: found.tool };
  } else {
    rows = args.source.rows as Record<string, unknown>[];
    ref = { inline: true };
  }
  const cap = env.rails.budget.max_rows_per_call;
  const unprocessed = Math.max(0, rows.length - cap);
  rows = rows.slice(0, cap);
  // Judge
  const policy: JudgePolicy = {
    name: "tool",
    on: "tool.result",
    tool: "judge",
    rows: ["rows"],
    row_fields: args.judge_fields,
    ask: { literal: args.ask },
    questions: args.questions,
    mode: "shadow",
    batch: 5,
    max_rows: cap,
  };
  const d: Decision = await env.lane.judge(
    policy,
    {
      result: "",
      rows,
      runInput: env.runInput,
      callId: "judge",
      deadlineMs: env.rails.budget.deadline_ms,
      ...(env.signal ? { signal: env.signal } : {}),
    },
    (a) => env.emitCall({ ...a, origin: "tool" }),
  );
  if (d.cost_usd > 0) env.charge(d.cost_usd);
  // Combine in code
  const gate = args.combine
    ? "all" in args.combine
      ? (args.combine.all ?? [])
      : (args.combine.any ?? [])
    : Object.keys(args.questions);
  const mode: "all" | "any" = args.combine && "any" in args.combine ? "any" : "all";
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
    const missing = missingOf(row, args.judge_fields);
    const scoreRec = {
      i,
      ref: "inline" in ref ? { inline: i } : { call_id: ref.call_id, index: i },
      scores: Object.fromEntries(
        Object.entries(s).map(([k, v]) => [k, Math.round(v * 1000) / 1000]),
      ),
    };
    scoresOut.push(scoreRec);
    // Evidence first, then the gate. A gating question whose fields the row does not carry is
    // undecided for that row, and undecided is not a no: the row is `unknown` only when the
    // questions that DO have evidence would otherwise let it through (all) or none of them let
    // it through (any). A decisive fail on present evidence is a rejection either way.
    const present = gate.filter((q) => {
      const dep = fieldsOfQuestion(args.questions[q] as JudgeQuestion, args.judge_fields);
      return !dep.every((f) => missing.includes(f));
    });
    const undecided = gate.filter((q) => !present.includes(q));
    const yes = (q: string) => (s[q] ?? 0) >= args.threshold;
    let verdict: "match" | "reject" | "unknown";
    if (mode === "all")
      verdict = present.some((q) => !yes(q)) ? "reject" : undecided.length ? "unknown" : "match";
    else verdict = present.some(yes) ? "match" : undecided.length ? "unknown" : "reject";
    if (verdict === "unknown") {
      unknownRows.push({
        i,
        missing: [
          ...new Set(
            undecided.flatMap((q) =>
              fieldsOfQuestion(args.questions[q] as JudgeQuestion, args.judge_fields).filter((f) =>
                missing.includes(f),
              ),
            ),
          ),
        ],
      });
      continue;
    }
    if (verdict === "reject") {
      rejected++;
      continue;
    }
    matched++;
    if (args.return === "matches") {
      const data = args.return_fields ? projectRow(row, args.return_fields) : undefined;
      const slim = data
        ? JSON.parse(JSON.stringify(data).slice(0, RETURN_ROW_CHARS * 4))
        : undefined;
      matches.push({ ...scoreRec, ...(slim ? { data: slim } : {}) });
    }
  }
  env.emitDecision({
    policy: "tool",
    mode: "tool",
    tool: "judge",
    call_id: "inline" in ref ? "inline" : ref.call_id,
    origin: "tool",
    rows_in: rows.length + unprocessed,
    rows_judged: d.rows_judged,
    rows_abstained: abstained,
    rows_capped: unprocessed,
    matched,
    rejected,
    unknown: unknownRows.length,
    questions: Object.keys(args.questions).length,
    calls: d.calls,
    cost_usd: d.cost_usd,
    input_tokens: d.input_tokens,
    latency_ms: d.latency_ms,
    model: d.model,
    ...(d.skipped ? { skipped: d.skipped } : {}),
  });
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
    ...(unknownRows.length ? { unknown_rows: unknownRows.slice(0, 50) } : {}),
    ...(d.skipped
      ? { note: `judging stopped early (${d.skipped}); abstained rows were not scored` }
      : {}),
    cost_usd: Math.round(d.cost_usd * 1e6) / 1e6,
    model: d.model,
    calls: d.calls,
  };
  return JSON.stringify(out);
}

export const JUDGE_TOOL_DESCRIPTION =
  "Screen many rows with a fast literal yes/no judge instead of reading them yourself: point at a tool call of this run (or inline rows), pick the fields it may read, write 1 to 8 one-property questions about `row`, get back counts and the matches with a probability each. It cannot count or compare dates. Numbers only: you write the take.";
