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
//  · Field authorization is decided by the RESOLVED source tool, never by a name the agent typed.
//  · Missing or truncated evidence is UNKNOWN, never a no: a gating question is undecided for a
//    row unless every field it depends on reached the judge; present evidence decides first.
//  · Spend is RESERVED against the per-run rail before dispatch and reconciled after, shared with
//    the shadow lane and restored across a resume, so concurrent calls cannot each read the full
//    remainder and a restart cannot re-bill.

import {
  type Decision,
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
  combine?: { all?: string[]; any?: string[] };
  threshold: number;
  return: "matches" | "scores" | "counts";
};

export type JudgeToolEnv = {
  lane: JudgeLane;
  rails: JudgeToolRails;
  /** The COMPLETE result of a tool call of THIS run (the engine resolves a spilled result from
   * its own metadata), or null. */
  callResult: (callId: string) => { tool: string; result: string } | null;
  /** Reserve `usd` against the per-run rail; returns the amount granted (0 = none). The caller
   * settles with `settle(granted, actual)`. Shared with the shadow lane, durable across resume. */
  reserve: (usd: number) => number;
  settle: (granted: number, actual: number) => void;
  emitCall: (attrs: Record<string, unknown>) => void;
  emitDecision: (attrs: Record<string, unknown>) => void;
  signal?: AbortSignal;
  /** Price per million input tokens, for the reservation estimate. */
  pricePerMtok: number;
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
  const list = (v: unknown, name: string): string[] => {
    if (!Array.isArray(v) || !v.length || !v.every(isPath))
      throw fail(`${name} must be a non-empty array of field names`);
    return v as string[];
  };
  const judge_fields = list(raw.judge_fields, "judge_fields");
  const return_fields =
    raw.return_fields === undefined ? undefined : list(raw.return_fields, "return_fields");
  const questions = parseQuestions(raw.questions, rails.budget.max_questions);
  let combine: JudgeToolArgs["combine"];
  if (raw.combine !== undefined) {
    if (!isObj(raw.combine) || own(raw.combine, "all") === own(raw.combine, "any"))
      throw fail('combine must be {"all": [...]} or {"any": [...]}');
    const key = own(raw.combine, "all") ? "all" : "any";
    const ids = raw.combine[key];
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      !ids.every((q) => typeof q === "string" && own(questions, q))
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
    source: hasCall
      ? { call_id: src.call_id as string }
      : { rows: src.rows as Record<string, unknown>[] },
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

/** The fields a question names (`row.<field>`), restricted to the judged ones; a question that
 * names none depends on every judged field. */
function fieldsOfQuestion(q: JudgeQuestion, judged: string[]): string[] {
  const named = [...q.instructions.matchAll(/`row\.([A-Za-z_][\w.-]*)`/g)].map((m) => m[1] ?? "");
  const known = named.filter((n) => judged.includes(n));
  return known.length ? known : judged;
}

/** Fields that did NOT reach the judge for this row, read from the outbound projection itself:
 * absent, empty, or dropped by the row cap. */
function missingFromProjection(proj: Record<string, unknown>, fields: string[]): string[] {
  return fields.filter((f) => {
    if (!own(proj, f)) return true;
    const v = proj[f];
    return v === null || v === "" || (Array.isArray(v) && v.length === 0);
  });
}

/** Conservative token estimate for the reservation: the rows and questions as sent. */
function estimateTokens(
  rows: Record<string, unknown>[],
  fields: string[],
  ask: string,
  nq: number,
): number {
  let chars = ask.length * Math.ceil(rows.length / 5);
  for (const r of rows) chars += JSON.stringify(projectRow(r, fields)).length + nq * 200;
  return Math.ceil(chars / 3);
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
  // Resolve the source FIRST: the resolved tool decides which field list applies.
  let rows: Record<string, unknown>[];
  let ref: { call_id: string; tool: string } | { inline: true };
  let sourceTool: string | undefined;
  if (args.source.call_id) {
    const found = env.callResult(args.source.call_id);
    if (!found)
      return `[tool error] judge: no completed tool call "${args.source.call_id}" in this run`;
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
    const resolved = resolveRows(parsed, {
      rows: paths,
      ...(policy?.columns ? { columns: policy.columns } : {}),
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
  // Reserve before dispatch: the whole estimate, or nothing.
  const nq = Object.keys(args.questions).length;
  const estimate = (estimateTokens(rows, args.judge_fields, args.ask, nq) * env.pricePerMtok) / 1e6;
  const granted = env.reserve(estimate);
  if (granted < estimate)
    return `[tool error] judge: this run's judge budget ($${env.rails.budget.max_cost_per_run_usd}) cannot cover this call (about $${estimate.toFixed(4)}); judge fewer rows or fewer questions`;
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
  let d: Decision;
  try {
    d = await env.lane.judge(
      policy,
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
    env.settle(granted, granted); // unknown outcome: keep the conservative charge
    return `[tool error] judge: ${e instanceof Error ? e.message : String(e)}`;
  }
  // Combine in code, on the evidence that actually reached the judge.
  const gate = args.combine
    ? own(args.combine, "all")
      ? (args.combine.all ?? [])
      : (args.combine.any ?? [])
    : Object.keys(args.questions);
  const mode: "all" | "any" = args.combine && own(args.combine, "any") ? "any" : "all";
  const byIndex = new Map(d.row_scores.map(([i, s]) => [i, s]));
  const matches: unknown[] = [];
  const unknownRows: { i: number; missing: string[] }[] = [];
  const scoresOut: unknown[] = [];
  let matched = 0;
  let rejected = 0;
  const abstained = rows.length - d.rows_judged;
  const deps = (q: string) =>
    fieldsOfQuestion(args.questions[q] as JudgeQuestion, args.judge_fields);
  for (let i = 0; i < rows.length; i++) {
    const s = byIndex.get(i);
    if (!s) continue; // abstained
    const row = rows[i] as Record<string, unknown>;
    const proj = projectRow(row, args.judge_fields);
    const missing = missingFromProjection(proj, args.judge_fields);
    const scoreRec = {
      i,
      ref: "inline" in ref ? { inline: i } : { call_id: ref.call_id, index: i },
      scores: Object.fromEntries(
        Object.entries(s).map(([k, v]) => [k, Math.round(v * 1000) / 1000]),
      ),
    };
    scoresOut.push(scoreRec);
    // A question is decided for this row only when EVERY field it depends on reached the judge.
    const present = gate.filter((q) => deps(q).every((f) => !missing.includes(f)));
    const undecided = gate.filter((q) => !present.includes(q));
    const yes = (q: string) => (s[q] ?? 0) >= args.threshold;
    let verdict: "match" | "reject" | "unknown";
    if (mode === "all")
      verdict = present.some((q) => !yes(q)) ? "reject" : undecided.length ? "unknown" : "match";
    else verdict = present.some(yes) ? "match" : undecided.length ? "unknown" : "reject";
    if (verdict === "unknown") {
      unknownRows.push({
        i,
        missing: [...new Set(undecided.flatMap((q) => deps(q).filter((f) => missing.includes(f))))],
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
    tool: sourceTool ?? "inline",
    call_id: "inline" in ref ? "inline" : ref.call_id,
    origin: "tool",
    rows_in: rows.length + unprocessed,
    rows_judged: d.rows_judged,
    rows_abstained: abstained,
    rows_capped: unprocessed,
    matched,
    rejected,
    unknown: unknownRows.length,
    questions: nq,
    calls: d.calls,
    cost_usd: d.cost_usd,
    reserved_usd: granted,
    input_tokens: d.input_tokens,
    latency_ms: d.latency_ms,
    model: d.model,
    ...(d.skipped ? { skipped: d.skipped } : {}),
  });
  env.settle(granted, d.cost_usd); // after the ledger row above, so the rail never dips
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
      ? { note: `judging stopped early (${d.skipped}); abstained rows were not scored` }
      : {}),
    cost_usd: Math.round(d.cost_usd * 1e6) / 1e6,
    model: d.model,
    calls: d.calls,
  };
  return JSON.stringify(out);
}

export const JUDGE_TOOL_DESCRIPTION =
  "Screen many rows with a fast literal yes/no judge instead of reading them yourself: point at a tool call of this run (or inline rows), pick the fields it may read, write 1 to 8 one-property questions about `row` (or `row.<field>`), get back counts and the matches with a probability each. It cannot count or compare dates. Numbers only: you write the take.";
