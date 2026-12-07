// SPDX-License-Identifier: Apache-2.0
// The judge lane (docs/spec-judge-lane.md, spec-judge-tool.md, spec-judge-required.md,
// spec-judge-generic.md): fast per-row judgments on tool results, declared by the OPERATOR in the
// bundle's `judge.json`. A provider (judge-providers.ts) answers the questions; the lane never
// speaks a wire.
//
// Modes: `shadow` records scores and leaves the result byte for byte; `tag` splices a verdict
// block into the head of the result; `filter` removes the rejected rows as well. The agent may
// also judge on its own terms through the `judge` tool and the recipe shelf, and a `require`
// rule makes a judgment part of a large fetch's parameters.
//
// Invariants the rest of the engine leans on:
//  · The judge answers yes/no questions over a state the engine assembles from an explicit
//    allowlist of row fields plus the user's ask, which the operator locates in the run input
//    with a marker (never the whole dispatch card). Missing evidence is never a "no".
//  · It never throws into a turn, runs only AFTER the tool outcome is durable, never outlives its
//    deadline or the run's cancellation, and never loses a row: a failed, malformed, timed-out or
//    unsent request abstains for its rows.
//  · judge.json is a FIXED operator file; what the agent may add rides the operator's rails.
//  · What leaves the box is the projected rows and the ask, scrubbed leaf by leaf, and only to
//    a provider the operator configured (a third-party classifier needs DELTA_JUDGE_EGRESS=1).

import {
  type Checks,
  type Derive,
  deriveRow,
  parseChecks,
  parseDerive,
  refsOf,
  runChecks,
} from "./judge-checks";
import type { JudgeBatch, JudgeProvider, JudgeResult } from "./judge-providers";
import { scrubText as scrubSecrets } from "./scrub";

/** Personal identifiers a classifier has no use for. Secrets are scrubbed by shape already;
 * this adds the three kinds of contact detail that have a shape too. A person's NAME has none
 * and is not caught here: keep it out of `row_fields`, and treat an ask that names someone as
 * leaving the box with that name. Deliberately narrow: an `https://` link, a linkedin.com path
 * and an email address are unmistakable, while a bare `node.js/react` in a skills list is not a
 * link and must reach the classifier as written. */
const IDENTIFIERS: [RegExp, string][] = [
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+\b/g, "[email]"],
  [/\bhttps?:\/\/[^\s"'<>)\]]+/gi, "[link]"],
  [/\b(?:[a-z0-9-]+\.)*linkedin\.com\/[^\s"'<>)\]]+/gi, "[link]"],
];
export function scrubIdentifiers(s: string): string {
  let out = s;
  for (const [re, as] of IDENTIFIERS) out = out.replace(re, as);
  return out;
}
/** Phone numbers, in the ask only: nine to fifteen digits with the usual separators. Not applied
 * to row fields, where the same shape is a date range (`2019-01 - 2024-03`) the judge needs. */
export const scrubPhones = (s: string): string =>
  s.replace(/(?<![\w.])[+(]?\d(?:[\s().-]*\d){8,14}(?![\w.])/g, "[phone]");

/** The tokens of a row's own name, read from the fields the operator says hold it. A name has no
 * shape, so it can only be removed where the row itself says what it is. Each whole value; each
 * word, trimmed of punctuation at its ends; each hyphen part. A word or part needs three
 * characters (a two-letter token such as "Ai" or "Li" would wipe "AI" out of every role); a whole
 * value needs two. Longest first, so a whole name goes before its parts. */
export function nameTokens(row: Record<string, unknown>, paths: readonly string[]): string[] {
  const set = new Set<string>();
  for (const p of paths) {
    const v = getPath(row, p);
    if (typeof v !== "string") continue;
    const whole = v.trim();
    if (whole.length >= 2) set.add(whole);
    for (const w of whole.split(/\s+/)) {
      const word = w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
      if (word.length >= 3) set.add(word);
      for (const part of word.split("-")) if (part.length >= 3) set.add(part);
    }
  }
  return [...set].sort((a, b) => b.length - a.length);
}

/** Replace each token where it stands as a whole word, whatever its case and whichever
 * apostrophe it is written with. */
export function redactNames(text: string, tokens: readonly string[]): string {
  let out = text;
  for (const t of tokens) {
    const body = t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/['’‘ʼ]/g, "['’‘ʼ]");
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, "giu"), "[name]");
  }
  return out;
}
const redactNamesDeep = (v: unknown, tokens: readonly string[]): unknown =>
  typeof v === "string"
    ? redactNames(v, tokens)
    : Array.isArray(v)
      ? v.map((x) => redactNamesDeep(x, tokens))
      : v && typeof v === "object"
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactNamesDeep(x, tokens)]))
        : v;

/** Every string the judge sends out: secrets by shape, then contact details by shape. */
/** Scrubbed, and well-formed: a lone surrogate (a tool's own truncation, a bad decode) serializes
 * as an escape an endpoint may refuse with a 400, losing the whole batch for one character. */
const scrubText = (s: string): string => scrubIdentifiers(scrubSecrets(s)).toWellFormed();
/** The first `n` UTF-16 units, never ending inside a surrogate pair. */
const cut = (s: string, n: number): string => {
  if (s.length <= n) return s;
  const last = s.charCodeAt(n - 1);
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? n - 1 : n);
};

import type { ToolDef } from "./tools";

export type JudgeQuestion = {
  instructions: string;
  criteria?: { true?: string; false?: string };
};

/** What `ask` is: the text of the run's input after a marker (up to an optional end marker), or a
 * literal. A marker, not a regex: linear, and it forces the operator to name the part of the input
 * that is the user's ask rather than ship the whole dispatch card. */
export type JudgeAsk =
  | {
      from: "run.input";
      after: string;
      until?: string;
      /** On a follow-up, prepend up to this many EARLIER asks of the same thread (each extracted
       * with the same markers), oldest first: "narrow to SF or NY" means nothing without the ask
       * it narrows. Default 0. */
      thread?: number;
    }
  | { literal: string };
export const THREAD_ASK_MAX = 8;
/** The combined ask when earlier turns ride along; the per-turn cap stays ASK_CHARS. */
export const THREAD_ASK_CHARS = 6_000;

/** A call argument (a dot path into the call's arguments) and the values that select it. */
export type ArgMatch = { arg: string; matches: string[] };

export type RequireRule = {
  when: ArgMatch;
  /** A trusted request argument at or under which the fetch is exempt (a small lookup). */
  unless?: { arg: string; lte: number };
  arg: string;
  /** The promoted recipe the model may pass by name when it has nothing better. */
  default: string;
  /** Operator text appended to the parameter's description: what THIS tool offers that pairs
   * with a judgment (a code screen on the same call, a field to request). The engine stays
   * product-neutral; the operator names the product. */
  hint?: string;
};

export type JudgePolicy = {
  name: string;
  on: "tool.result";
  /** Exact tool name. One policy per tool. */
  tool: string;
  /** Optional scope: only calls whose argument at `when.arg` is one of `when.matches` are judged
   * (and only they can require a judgment). One tool can return people on some operations and
   * companies or counts on others; this keys the policy on the operation the caller asked for,
   * with nothing asked of the producer. */
  when?: ArgMatch;
  /** Dot paths (with `[i]` indices) into the parsed JSON result; the first that resolves to a
   * non-empty array is the row list. Several because one tool can answer in several shapes
   * (Aperture: `output.data` for people-search, `output.results.people` for nlp-search). */
  rows: string[];
  /** Optional: a path to a string array naming the columns of ARRAY rows (a columnar tier). When
   * the rows are arrays and this resolves, each row is zipped into an object so `row_fields`
   * can address it. `<rows path>_columns` is tried by default. */
  columns?: string;
  /** Optional: a dot path into the result that, when it resolves to a truthy value, declares that
   * every row element is a MATCH LIST (a bulk endpoint: one list per requested id): one match is
   * the row, zero or several matches is nobody to judge. Declared by the producer, never inferred
   * from shape (a one-column tuple holding an array is indistinguishable from a match list). */
  bulk?: string;
  /** Optional: `{path, is}`. Once set, a result is judged only when `path` resolves to exactly
   * `is`; another kind OR a missing declaration is skipped (`kind`): company rows share the
   * people path on some tools, the harness cannot tell them apart by path, and a producer that
   * drops the flag must not silently re-enable scoring. Declared by the producer per page
   * (Aperture sets `payload._rows_kind` = person | company | mixed). */
  kind?: { path: string; is: string };
  /** Row keys (dot paths) copied into the judge state. Explicit: nothing else leaves the box. */
  row_fields: string[];
  /** Row fields that hold the row's own name (a person's `name`, `first_name`, `last_name`).
   * Their words are removed from every string of that row that leaves for the classifier.
   * Unset = nothing removed: on a list of companies the name IS the evidence. */
  redact_names?: string[];
  /** The judge as a REQUIRED parameter of the fetch (slice 2c): when the call's `when.arg` is one
   * of `matches` (and not exempted by `unless`), the call must carry `arg` (a judgment: a shelf
   * recipe, or one adapted for this ask) or it is refused before anything is fetched; the
   * judgment then tags the result. Only with mode `tag`. */
  require?: RequireRule;
  /** Set only on the per-call policy of a required fetch: which questions gate the verdict and
   * how (the recipe's or the caller's `combine`); absent = every thresholded question, `all`. */
  combine?: { all?: string[]; any?: string[] };
  ask: JudgeAsk;
  /** May be empty when `checks` carry the whole verdict: then no judge is called. */
  questions: Record<string, JudgeQuestion>;
  /** Values computed from the FULL row before projection (judge-checks.ts): the judge sees them
   * as fields, questions may name them, checks read them. */
  derive?: Derive;
  /** Boolean rules over source and derived values: each gates the verdict like a question, with
   * no judge call. */
  checks?: Checks;
  /** Per question: below this a score is a decided no; between it and `threshold` the question
   * is unknown. Default = the threshold (binary). */
  reject?: Record<string, number>;
  /** `shadow`: score and record, the result untouched. `tag`: the same judgment, and its verdict
   * is spliced into the result's head before the model reads it (rows untouched, indices only).
   * `filter`: as tag, and each rejected row is replaced in place by `REMOVED_ROW`, so indices
   * hold (the untouched result is kept in an engine-owned file the block names). */
  mode: "shadow" | "tag" | "filter";
  /** Per question, in (0,1). In shadow it only counts `rows_would_filter`. Never empty. */
  threshold?: Record<string, number>;
  /** Rows per request (1..20). Small batches limit cross-row contamination by a hostile row. */
  batch: number;
  max_rows: number;
};

/** Operator rails for the agent-callable `judge` tool (slice 2). Everything the agent may do with
 * the judge sits inside these numbers; the agent picks fields and questions, the operator decides
 * whether the tool exists, which fields may be judged or returned, and the spend. */
export type JudgeToolRails = {
  enabled: boolean;
  /** Fields the agent may judge or return, per source tool name; `*` is the default list. */
  fields: Record<string, string[]>;
  budget: {
    max_cost_per_run_usd: number;
    max_rows_per_call: number;
    max_questions: number;
    deadline_ms: number;
  };
  /** Which source forms the tool accepts. */
  sources: { call_id: boolean; inline: boolean };
  /** The recipe shelf policy: who may load a draft, and which name→hash pairs the operator
   * promoted (a promoted file whose hash drifted fails closed). */
  recipes: {
    drafts: "own" | "all" | "none";
    promoted: Record<string, string>;
    /** A promoted recipe whose questions apply when a call gives none: with it, the first
     * call is `judge({source, ask})`. */
    default?: string;
  };
};

/** Who answers: TypeSafe's classifier (the default when a key is set) or any chat model through
 * the operator's configured providers. */
export type JudgeProviderSpec = { kind: "typesafe" } | { kind: "chat"; model?: string };
export type JudgeFile = {
  version: 1;
  policies: JudgePolicy[];
  tool?: JudgeToolRails;
  provider?: JudgeProviderSpec;
};
export const TOOL_DEFAULTS: JudgeToolRails["budget"] = {
  max_cost_per_run_usd: 0.25,
  max_rows_per_call: 500,
  max_questions: 8,
  deadline_ms: 30_000,
};

export const JUDGE_DEFAULTS = { batch: 5, max_rows: 200 } as const;
/** Caps on what one request carries: the state is what leaves the box. */
export const ASK_CHARS = 2_000;
/** Per-row state cap. 12,000 so a rich profile row (a bulk page: experiences, education,
 * skills, each already bounded to 20 items) fits WHOLE; a row whose tail is dropped is
 * undecidable for an unnamed question, and that was every bulk row at 6,000. Five rows of
 * the largest kind make a request of about 21k tokens, inside the judge's 64k window. */
export const ROW_CHARS = 12_000;
const LEAF_CHARS = 1_000;
const ITEM_CHARS = 300;
const ARRAY_ITEMS = 20;
const BATCH_MAX = 20;
const ROWS_MAX = 500;
const FILE_MAX_BYTES = 100_000;
const MARKER_MAX_CHARS = 200;
/** Requests in flight across the whole process, whatever the number of parallel tool calls. */
const CONCURRENCY = 4;
/** Wall-clock the lane may add to one tool result; rows not judged by then abstain. */
export const RESULT_DEADLINE_MS = 8_000;
/** Consecutive failed requests that pause the lane, and for how long. */
const COOLDOWN_AFTER = 3;
const COOLDOWN_MS = 60_000;
const POLICY_KEYS: ReadonlySet<string> = new Set([
  "on",
  "tool",
  "when",
  "rows",
  "columns",
  "bulk",
  "kind",
  "require",
  "derive",
  "checks",
  "reject",
  "combine",
  "row_fields",
  "redact_names",
  "ask",
  "questions",
  "mode",
  "threshold",
  "batch",
  "max_rows",
]);
const RESERVED_ON: ReadonlySet<string> = new Set(["before_turn", "run.start", "loop"]);

/** Parse + validate `judge.json`. Strict on purpose and shared by boot and `delta bundle apply`:
 * a bad file is a named failure, never a silently inert lane. `undefined`/empty → no policies. */
export function parseJudgeFile(raw: string | undefined): JudgeFile {
  if (!raw || !raw.trim()) return { version: 1, policies: [] };
  if (Buffer.byteLength(raw) > FILE_MAX_BYTES) throw new Error("judge.json: over the 100KB cap");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("judge.json: not valid JSON");
  }
  if (!isObj(parsed)) throw new Error("judge.json: must be a JSON object");
  if (parsed.version !== 1) throw new Error("judge.json: version must be 1");
  if (parsed.policies !== undefined && !isObj(parsed.policies))
    throw new Error("judge.json: policies must be an object keyed by policy name");
  const tool = parsed.tool === undefined ? undefined : parseToolRails(parsed.tool);
  const provider = parsed.provider === undefined ? undefined : parseProviderSpec(parsed.provider);
  const extra = { ...(tool ? { tool } : {}), ...(provider ? { provider } : {}) };
  if (!parsed.policies) return { version: 1, policies: [], ...extra };
  const policies: JudgePolicy[] = [];
  const tools = new Set<string>();
  for (const [name, v] of Object.entries(parsed.policies)) {
    if (!/^[\w.-]{1,64}$/.test(name))
      throw new Error(`judge.json: policy name "${name}" must match [A-Za-z0-9_.-]{1,64}`);
    const p = parsePolicy(name, v);
    if (tools.has(p.tool))
      throw new Error(`judge.json: policies.${name}: tool "${p.tool}" already has a policy`);
    tools.add(p.tool);
    policies.push(p);
  }
  for (const p of policies) {
    if (!p.require) continue;
    if (!tool?.enabled)
      throw new Error(
        `judge.json: policies.${p.name}: require needs an enabled tool section (its rails and shelf)`,
      );
    if (tool.recipes.promoted[p.require.default] === undefined)
      throw new Error(
        `judge.json: policies.${p.name}: require.default "${p.require.default}" must be a promoted recipe`,
      );
  }
  return { version: 1, policies, ...extra };
}

function parseProviderSpec(v: unknown): JudgeProviderSpec {
  const bad = (m: string) => new Error(`judge.json: provider: ${m}`);
  if (!isObj(v)) throw bad("must be an object");
  for (const k of Object.keys(v))
    if (k !== "kind" && k !== "model") throw bad(`unknown key "${k}"`);
  if (v.kind === "typesafe") {
    if (v.model !== undefined) throw bad("typesafe takes its model from DELTA_JUDGE_MODEL");
    return { kind: "typesafe" };
  }
  if (v.kind !== "chat") throw bad('kind must be "typesafe" or "chat"');
  if (v.model !== undefined && (typeof v.model !== "string" || !/^[\w./:-]{1,128}$/.test(v.model)))
    throw bad("model must be a model slug");
  return { kind: "chat", ...(typeof v.model === "string" ? { model: v.model } : {}) };
}

/** Does this call fall under the policy's requirement? Decided on trusted request arguments only. */
/** Dot paths into the arguments (`endpoint`, `body.pageSize`), own properties only. */
const argIn = (args: Record<string, unknown>, w: ArgMatch): boolean => {
  const v = getPath(args, w.arg);
  return typeof v === "string" && w.matches.includes(v);
};

/** Whether this call is in the policy's scope (`when`); a policy without one judges every call. */
export function policyApplies(
  policy: Pick<JudgePolicy, "when">,
  args: Record<string, unknown>,
): boolean {
  return !policy.when || argIn(args, policy.when);
}

export function requireApplies(
  policy: Pick<JudgePolicy, "require" | "when">,
  args: Record<string, unknown>,
): boolean {
  const r = policy.require;
  if (!r || !policyApplies(policy, args) || !argIn(args, r.when)) return false;
  if (r.unless) {
    const n = getPath(args, r.unless.arg);
    if (typeof n === "number" && n <= r.unless.lte) return false;
  }
  return true;
}

/** The named tool as the model sees it under a `require` rule: one added `judge` property (a
 * collision is a boot error), one added sentence, and an execute that refuses a qualifying call
 * without a judgment and strips the judgment before the call reaches the tool (the tool never
 * sees it). The run loop validates the judgment fully before this executes; this wrapper is
 * the last line for paths that bypass the loop. Deterministic and ask-independent, so the
 * tool schema hash is stable. */
export function withRequiredJudge(
  def: ToolDef,
  policy: JudgePolicy,
  /** The promoted recipes an operator wants named at the call site (name + purpose, at most
   * 12), so a per-ask-type judgment can be chosen by name where the fetch is decided. Static
   * at registration, so the schema hash stays stable. */
  shelf: readonly { name: string; purpose: string }[] = [],
): ToolDef {
  const r = policy.require;
  if (!r) return def;
  const params = def.parameters as { properties?: unknown };
  const props = isObj(params.properties) ? params.properties : {};
  if (Object.hasOwn(props, r.arg))
    throw new Error(
      `judge.json: policies.${policy.name}: tool ${def.name} already has a "${r.arg}" parameter`,
    );
  const ops = r.when.matches.join(", ");
  const listed = shelf
    .filter((x) => x.name !== r.default)
    .slice(0, 12)
    .map((x) => `${x.name} (${x.purpose.replace(/\s+/g, " ").slice(0, 120)})`);
  const shelfText = listed.length
    ? ` Other tested recipes on the shelf, pick by name when one matches the ask: ${listed.join("; ")}.`
    : "";
  const judgeSchema = {
    type: "object",
    description: `REQUIRED when ${r.when.arg} is one of: ${ops}${r.unless ? ` (unless ${r.unless.arg} <= ${r.unless.lte})` : ""}. The judgment applied to every row that comes back, before you read them. {"recipe": "${r.default}"} is the operator's tested generic question; it does not know THIS ask's rules, so add one yes/no question per rule the ask states (a tenure limit, a required title or tier, a degree year, an exclusion) as "questions" ({id: {instructions}} about \`row\`; 1 to 8, one property each, literal, no arithmetic; they are ADDED to the recipe's, all must be yes, unless "replace": true). A rule that is arithmetic (months in role, a count, a length, a total) goes in "derive" + "checks" instead of a question, and code decides it. ${policy.mode === "filter" ? 'Each rejected row is replaced in place by {"_removed":"judge"}, so every other row keeps its index and path (the untouched result is in the file _judge.full).' : "Use _judge to skip reviewing the rows it rejects (they stay in the result, unread)."} "threshold", "reject" and "judge_fields" adapt it too. The result carries _judge with matched / rejected / unknown row indices.${shelfText}${r.hint ? ` ${r.hint}` : ""}`,
    properties: {
      recipe: { type: "string", description: "a shelf recipe name" },
      questions: { type: "object", description: "id: {instructions, criteria?}" },
      derive: {
        type: "object",
        description:
          'name: {months_between: [field | "now", field | "now"]} | {days_between: [...]} | {len: field} | {sum: field}',
      },
      checks: {
        type: "object",
        description:
          "id: {lte | lt | gte | gt: [field, number]} | {eq | ne: [field, value]} | {in: [field, [values]]} | {exists: field}",
      },
      combine: {
        type: "object",
        description: "{all: [ids]} or {any: [ids]}; only with replace: true",
      },
      threshold: { type: "number" },
      reject: {
        type: "number",
        description: "below this a score is a no; between it and threshold, unknown",
      },
      replace: {
        type: "boolean",
        description: "swap the recipe's questions/derive/checks for yours",
      },
      judge_fields: { type: "array", items: { type: "string" } },
    },
  };
  return {
    ...def,
    description: `${def.description} A judge is required on list fetches (${ops}): see the ${r.arg} parameter.`,
    parameters: {
      ...(def.parameters as Record<string, unknown>),
      properties: { ...props, [r.arg]: judgeSchema },
    },
    execute: async (args, ctx) => {
      if (requireApplies(policy, args) && !isObj(args[r.arg]))
        return `[tool error] this fetch needs a judge: pass {"${r.arg}": {"recipe": "${r.default}"}} for the operator's default, or start from it and add questions for this ask`;
      const { [r.arg]: _judge, ...rest } = args;
      return def.execute(rest, ctx);
    },
  };
}

const TOOL_KEYS: ReadonlySet<string> = new Set([
  "enabled",
  "fields",
  "budget",
  "sources",
  "recipes",
]);
function parseToolRails(v: unknown): JudgeToolRails {
  const at = (msg: string) => new Error(`judge.json: tool: ${msg}`);
  if (!isObj(v)) throw at("must be an object");
  for (const k of Object.keys(v)) if (!TOOL_KEYS.has(k)) throw at(`unknown key "${k}"`);
  if (typeof v.enabled !== "boolean") throw at("enabled must be true or false");
  const fields: Record<string, string[]> = {};
  if (v.fields !== undefined) {
    if (!isObj(v.fields)) throw at("fields must be an object of tool name (or *) to field lists");
    for (const [tool, list] of Object.entries(v.fields)) {
      if (tool !== "*" && !/^[\w.:-]{1,128}$/.test(tool))
        throw at(`fields: bad tool name "${tool}"`);
      if (!Array.isArray(list) || !list.length || !list.every(isPath))
        throw at(`fields.${tool} must be a non-empty array of dot paths`);
      fields[tool] = list as string[];
    }
  }
  if (v.enabled && !Object.keys(fields).length)
    throw at('an enabled tool needs at least one fields list (use "*" for a default)');
  const b = v.budget === undefined ? {} : v.budget;
  if (!isObj(b)) throw at("budget must be an object");
  const num = (k: keyof JudgeToolRails["budget"], lo: number, hi: number) => {
    const x = b[k] ?? TOOL_DEFAULTS[k];
    if (typeof x !== "number" || !Number.isFinite(x) || x < lo || x > hi)
      throw at(`budget.${k} must be a number in ${lo}..${hi}`);
    return x;
  };
  const budget = {
    max_cost_per_run_usd: num("max_cost_per_run_usd", 0, 100),
    max_rows_per_call: Math.floor(num("max_rows_per_call", 1, ROWS_MAX)),
    max_questions: Math.floor(num("max_questions", 1, 8)),
    deadline_ms: Math.floor(num("deadline_ms", 1_000, 120_000)),
  };
  const src = v.sources === undefined ? {} : v.sources;
  if (!isObj(src)) throw at("sources must be an object");
  const flag = (k: string) => {
    const x = src[k] ?? true;
    if (typeof x !== "boolean") throw at(`sources.${k} must be true or false`);
    return x;
  };
  const rc = v.recipes === undefined ? {} : v.recipes;
  if (!isObj(rc)) throw at("recipes must be an object");
  for (const k of Object.keys(rc))
    if (k !== "drafts" && k !== "promoted" && k !== "default")
      throw at(`recipes: unknown key "${k}"`);
  const drafts = rc.drafts ?? "own";
  if (drafts !== "own" && drafts !== "all" && drafts !== "none")
    throw at("recipes.drafts must be own, all or none");
  const promoted: Record<string, string> = {};
  if (rc.promoted !== undefined) {
    if (!isObj(rc.promoted)) throw at("recipes.promoted must be an object of name: hash");
    for (const [name, h] of Object.entries(rc.promoted)) {
      if (!/^[a-z0-9][a-z0-9-]{1,48}$/.test(name)) throw at(`recipes.promoted: bad name "${name}"`);
      if (typeof h !== "string" || !/^[0-9a-f]{64}$/.test(h))
        throw at(`recipes.promoted.${name} must be a sha256 hex hash`);
      promoted[name] = h;
    }
  }
  let dflt: string | undefined;
  if (rc.default !== undefined) {
    if (typeof rc.default !== "string" || !/^[a-z0-9][a-z0-9-]{1,48}$/.test(rc.default))
      throw at("recipes.default must be a recipe name");
    if (promoted[rc.default] === undefined)
      throw at(`recipes.default "${rc.default}" must be a promoted recipe`);
    dflt = rc.default;
  }
  return {
    enabled: v.enabled,
    fields,
    budget,
    sources: { call_id: flag("call_id"), inline: flag("inline") },
    recipes: { drafts, promoted, ...(dflt ? { default: dflt } : {}) },
  };
}

/** `{all: [ids]}` or `{any: [ids]}` over known question and check ids, each once. */
export function parseCombine(
  v: unknown,
  ids: Record<string, unknown>,
  at: (m: string) => Error = (m) => new Error(m),
): { all?: string[]; any?: string[] } {
  if (!isObj(v) || Object.hasOwn(v, "all") === Object.hasOwn(v, "any"))
    throw at('combine must be {"all": [...]} or {"any": [...]}');
  const key = Object.hasOwn(v, "all") ? "all" : "any";
  const list = v[key];
  if (
    !Array.isArray(list) ||
    !list.length ||
    !list.every((q) => typeof q === "string" && Object.hasOwn(ids, q))
  )
    throw at(`combine.${key} must list known question or check ids`);
  if (new Set(list).size !== list.length) throw at(`combine.${key} lists an id twice`);
  return { [key]: list as string[] };
}

/** The rules a definition must meet wherever it is written (judge.json, a recipe, a tool call):
 * question and check ids share one namespace; a derived name may not shadow a projected field;
 * every field a derive or check reads is one the judge may read; a question may name derived
 * values. Throws with the offender named. */
export function checkDefinition(
  fields: readonly string[],
  questions: Record<string, JudgeQuestion>,
  derive: Derive | undefined,
  checks: Checks | undefined,
  at: (m: string) => Error = (m) => new Error(m),
): void {
  const keys = new Set(fields.map(safeKey));
  for (const name of Object.keys(derive ?? {}))
    if (keys.has(name)) throw at(`derive "${name}" collides with a projected field`);
  for (const id of Object.keys(checks ?? {}))
    if (Object.hasOwn(questions, id)) throw at(`check "${id}" is also a question id`);
  const outside = refsOf(derive, checks).filter((f) => !fields.includes(f));
  if (outside.length)
    throw at(`derive/checks read ${outside.join(", ")}, not in the judged fields; add the field`);
  const derived = new Set(Object.keys(derive ?? {}));
  for (const [qn, q] of Object.entries(questions)) {
    const bad = namedFields(q).filter((f) => !fields.includes(f) && !derived.has(f));
    if (bad.length)
      throw at(
        `question "${qn}" names ${bad.map((f) => `row.${f}`).join(", ")} which is not a judged or derived field; add the field or drop the reference`,
      );
  }
}

/** Validate a question map written by the AGENT (the tool), with the same rules as the file. */
export function parseQuestions(v: unknown, max: number): Record<string, JudgeQuestion> {
  const at = (msg: string) => new Error(msg);
  if (!isObj(v) || !Object.keys(v).length) throw at("questions must be a non-empty object");
  if (Object.keys(v).length > max) throw at(`at most ${max} questions`);
  const out: Record<string, JudgeQuestion> = {};
  for (const [qn, q] of Object.entries(v)) {
    if (!isIdent(qn)) throw at(`question "${qn}" must be an identifier`);
    if (!isObj(q)) throw at(`question "${qn}" must be an object`);
    if (
      typeof q.instructions !== "string" ||
      !q.instructions.trim() ||
      q.instructions.length > 2_000
    )
      throw at(`question "${qn}": instructions must be a string of at most 2000 chars`);
    if (q.criteria !== undefined) {
      if (!isObj(q.criteria)) throw at(`question "${qn}": criteria must be {true, false}`);
      for (const [ck, cv] of Object.entries(q.criteria))
        if ((ck !== "true" && ck !== "false") || typeof cv !== "string" || cv.length > 500)
          throw at(
            `question "${qn}": criteria keys are true/false with string values under 500 chars`,
          );
    }
    out[qn] = {
      instructions: q.instructions,
      ...(q.criteria ? { criteria: q.criteria as JudgeQuestion["criteria"] } : {}),
    };
  }
  return out;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const isPath = (s: unknown): s is string =>
  typeof s === "string" &&
  /^[A-Za-z_][\w-]*(\[\d+\])*(\.[A-Za-z_][\w-]*(\[\d+\])*)*$/.test(s) &&
  !/(^|\.)(__proto__|constructor|prototype)(\.|\[|$)/.test(s);
const isIdent = (s: string) =>
  /^[A-Za-z_]\w{0,63}$/.test(s) && !/^(__proto__|constructor|prototype)$/.test(s);

const isEmptyObj = (v: unknown) => isObj(v) && Object.keys(v).length === 0;
/** A bulk endpoint answers one MATCH LIST per requested id (Fiber `kitchen-sink/bulk/profile`:
 * `data[i] = [matches for input i]`, objects at the slim tiers, tuples at the columnar ones), and
 * the gateway carries that wrapper through every tier. Applied only when the result declares it
 * (`policy.bulk`): one match is the row; zero or several matches is nobody to judge, kept as an
 * empty row so indices hold and it abstains unsent. */
const unwrapMatches = (r: unknown): unknown =>
  Array.isArray(r) ? (r.length === 1 ? r[0] : {}) : r;

function parseArgMatch(w: unknown, label: string, at: (m: string) => Error): ArgMatch {
  if (
    !isObj(w) ||
    !isPath(w.arg) ||
    !Array.isArray(w.matches) ||
    !w.matches.length ||
    !w.matches.every((x) => typeof x === "string" && x.length > 0 && x.length <= 128)
  )
    throw at(`${label} must be {arg: <name>, matches: [non-empty strings]}`);
  return { arg: w.arg as string, matches: [...(w.matches as string[])] };
}

function parsePolicy(name: string, v: unknown): JudgePolicy {
  const at = (msg: string) => new Error(`judge.json: policies.${name}: ${msg}`);
  if (!isObj(v)) throw at("must be an object");
  for (const k of Object.keys(v)) if (!POLICY_KEYS.has(k)) throw at(`unknown key "${k}"`);
  if (v.on !== "tool.result")
    throw at(
      RESERVED_ON.has(String(v.on))
        ? `on="${v.on}" is reserved for a later slice`
        : `on must be "tool.result"`,
    );
  if (typeof v.tool !== "string" || !/^[\w.:-]{1,128}$/.test(v.tool))
    throw at("tool must be an exact tool name");
  const rowsPaths = typeof v.rows === "string" ? [v.rows] : v.rows;
  if (!Array.isArray(rowsPaths) || !rowsPaths.length || !rowsPaths.every(isPath))
    throw at("rows must be a dot path like output.data, or a list of them");
  if (v.columns !== undefined && !isPath(v.columns)) throw at("columns must be a dot path");
  if (v.bulk !== undefined && !isPath(v.bulk)) throw at("bulk must be a dot path");
  if (v.kind !== undefined) {
    const k = v.kind;
    if (!isObj(k) || !isPath(k.path) || typeof k.is !== "string" || !/^[\w-]{1,32}$/.test(k.is))
      throw at("kind must be {path: <dot path>, is: <word>}");
  }
  if (!Array.isArray(v.row_fields) || !v.row_fields.length || !v.row_fields.every(isPath))
    throw at("row_fields must be a non-empty array of dot paths");
  {
    const coll = keyCollisions(v.row_fields as string[]);
    if (coll.length) throw at(`row_fields collide after flattening: ${coll.join(", ")}`);
  }
  const derive = v.derive === undefined ? undefined : parseDerive(v.derive, at);
  const checks = v.checks === undefined ? undefined : parseChecks(v.checks, at);
  if (!isObj(v.questions) || (!Object.keys(v.questions).length && !checks))
    throw at("questions must be a non-empty object (or checks must carry the verdict)");
  // A checks-only policy asks the judge nothing, so it needs no ask.
  const ask =
    v.ask === undefined && !Object.keys(v.questions).length ? { literal: "" } : parseAsk(v.ask, at);
  const questions: Record<string, JudgeQuestion> = {};
  for (const [qn, q] of Object.entries(v.questions)) {
    if (!isIdent(qn)) throw at(`question "${qn}" must be an identifier`);
    if (!isObj(q)) throw at(`question "${qn}" must be an object`);
    if (q.type !== undefined && q.type !== "noul")
      throw at(`question "${qn}": only type noul in this slice`);
    if (
      typeof q.instructions !== "string" ||
      !q.instructions.trim() ||
      q.instructions.length > 2_000
    )
      throw at(`question "${qn}": instructions must be a string of at most 2000 chars`);
    if (q.criteria !== undefined) {
      if (!isObj(q.criteria)) throw at(`question "${qn}": criteria must be {true, false}`);
      for (const [ck, cv] of Object.entries(q.criteria))
        if ((ck !== "true" && ck !== "false") || typeof cv !== "string" || cv.length > 500)
          throw at(
            `question "${qn}": criteria keys are true/false with string values under 500 chars`,
          );
    }
    questions[qn] = {
      instructions: q.instructions,
      ...(q.criteria ? { criteria: q.criteria as JudgeQuestion["criteria"] } : {}),
    };
  }
  checkDefinition(v.row_fields as string[], questions, derive, checks, at);
  if (v.mode !== undefined && v.mode !== "shadow" && v.mode !== "tag" && v.mode !== "filter")
    throw at("mode must be shadow, tag or filter");
  let threshold: Record<string, number> | undefined;
  if (v.threshold !== undefined) {
    if (!isObj(v.threshold)) throw at("threshold must be an object");
    threshold = {};
    for (const [k, t] of Object.entries(v.threshold)) {
      if (!(k in questions)) throw at(`threshold names unknown question "${k}"`);
      if (typeof t !== "number" || !(t > 0 && t < 1))
        throw at(`threshold.${k} must be a number in (0,1)`);
      threshold[k] = t;
    }
    if (!Object.keys(threshold).length) threshold = undefined; // {} means "none", never "all"
  }
  let reject: Record<string, number> | undefined;
  if (v.reject !== undefined) {
    if (!isObj(v.reject)) throw at("reject must be an object");
    reject = {};
    for (const [k, r] of Object.entries(v.reject)) {
      const t = threshold?.[k];
      if (t === undefined) throw at(`reject names "${k}", which has no threshold`);
      if (typeof r !== "number" || !(r > 0 && r <= t))
        throw at(`reject.${k} must be a number in (0, threshold.${k}]`);
      reject[k] = r;
    }
  }
  const combine =
    v.combine === undefined
      ? undefined
      : parseCombine(v.combine, { ...(threshold ?? {}), ...checks }, (m) =>
          at(`${m} (a question needs a threshold to be combined)`),
        );
  const batch = v.batch ?? JUDGE_DEFAULTS.batch;
  if (!Number.isInteger(batch) || (batch as number) < 1 || (batch as number) > BATCH_MAX)
    throw at(`batch must be an integer 1..${BATCH_MAX}`);
  const maxRows = v.max_rows ?? JUDGE_DEFAULTS.max_rows;
  if (!Number.isInteger(maxRows) || (maxRows as number) < 1 || (maxRows as number) > ROWS_MAX)
    throw at(`max_rows must be an integer 1..${ROWS_MAX}`);
  if (v.mode !== undefined && v.mode !== "shadow" && !threshold && !checks)
    throw at(`mode ${v.mode} needs a threshold or checks (what counts as a match)`);
  const when = v.when !== undefined ? parseArgMatch(v.when, "when", at) : undefined;
  let require: RequireRule | undefined;
  if (v.require !== undefined) {
    const r = v.require;
    if (!isObj(r)) throw at("require must be an object");
    for (const k of Object.keys(r))
      if (!["when", "unless", "arg", "default", "hint"].includes(k))
        throw at(`require: unknown key "${k}"`);
    const w = parseArgMatch(r.when, "require.when", at);
    // A judgment required where the policy does not judge would be asked for and ignored.
    if (when && (w.arg !== when.arg || !w.matches.every((m) => when.matches.includes(m))))
      throw at("require.when must sit inside the policy's when (same arg, a subset of matches)");
    let unless: RequireRule["unless"];
    if (r.unless !== undefined) {
      const u = r.unless;
      if (!isObj(u) || !isPath(u.arg) || typeof u.lte !== "number" || !Number.isFinite(u.lte))
        throw at("require.unless must be {arg: <name>, lte: <number>}");
      unless = { arg: u.arg, lte: u.lte };
    }
    if (typeof r.arg !== "string" || !isIdent(r.arg))
      throw at("require.arg must be an argument name");
    if (typeof r.default !== "string" || !/^[a-z0-9][a-z0-9-]{1,48}$/.test(r.default))
      throw at("require.default must be a recipe name");
    if (v.mode !== "tag" && v.mode !== "filter")
      throw at("require needs mode tag or filter (the judgment marks the result)");
    if (r.hint !== undefined && (typeof r.hint !== "string" || r.hint.length > 400))
      throw at("require.hint must be a string of at most 400 chars");
    require = {
      when: w,
      ...(unless ? { unless } : {}),
      arg: r.arg,
      default: r.default,
      ...(typeof r.hint === "string" && r.hint.trim() ? { hint: r.hint.trim() } : {}),
    };
  }
  return {
    name,
    on: "tool.result",
    tool: v.tool,
    ...(when ? { when } : {}),
    rows: rowsPaths as string[],
    ...(typeof v.columns === "string" ? { columns: v.columns } : {}),
    ...(typeof v.bulk === "string" ? { bulk: v.bulk } : {}),
    ...(isObj(v.kind) ? { kind: { path: v.kind.path as string, is: v.kind.is as string } } : {}),
    ...(require ? { require } : {}),
    row_fields: v.row_fields as string[],
    ...(redactNamesOf(v.redact_names, at) ? { redact_names: v.redact_names as string[] } : {}),
    ask,
    questions,
    ...(derive ? { derive } : {}),
    ...(checks ? { checks } : {}),
    ...(reject ? { reject } : {}),
    ...(combine ? { combine } : {}),
    mode: (v.mode ?? "shadow") as JudgePolicy["mode"],
    ...(threshold ? { threshold } : {}),
    batch: batch as number,
    max_rows: maxRows as number,
  };
}

function parseAsk(v: unknown, at: (m: string) => Error): JudgeAsk {
  if (!isObj(v))
    throw at('ask must be {"from":"run.input","after":"<marker>"} or {"literal":"..."}');
  if (typeof v.literal === "string") {
    if (!v.literal.trim() || v.literal.length > ASK_CHARS)
      throw at(`ask.literal must be 1..${ASK_CHARS} chars`);
    return { literal: v.literal };
  }
  if (v.from !== "run.input") throw at('ask.from must be "run.input"');
  if (typeof v.after !== "string" || !v.after.trim() || v.after.length > MARKER_MAX_CHARS)
    throw at(
      `ask.after is required: the marker the user's ask follows in the run input (1..${MARKER_MAX_CHARS} chars)`,
    );
  if (
    v.until !== undefined &&
    (typeof v.until !== "string" || !v.until || v.until.length > MARKER_MAX_CHARS)
  )
    throw at(`ask.until must be a marker of 1..${MARKER_MAX_CHARS} chars`);
  if (
    v.thread !== undefined &&
    (!Number.isInteger(v.thread) ||
      (v.thread as number) < 0 ||
      (v.thread as number) > THREAD_ASK_MAX)
  )
    throw at(`ask.thread must be an integer 0..${THREAD_ASK_MAX}`);
  if (v.thread && v.until === undefined)
    throw at("ask.thread needs ask.until: history is only extracted between both markers");
  return {
    from: "run.input",
    after: v.after,
    ...(v.thread !== undefined ? { thread: v.thread as number } : {}),
    ...(typeof v.until === "string" ? { until: v.until } : {}),
  };
}

/** The policy for a tool, if any (exact names only in this slice). */
/** `redact_names`: absent, or up to six dot paths. Returns whether it is set. */
function redactNamesOf(v: unknown, at: (m: string) => Error): boolean {
  if (v === undefined) return false;
  if (
    !Array.isArray(v) ||
    !v.length ||
    v.length > 6 ||
    !v.every((p) => typeof p === "string" && /^[\w.[\]]+$/.test(p))
  )
    throw at("redact_names must be one to six row field paths");
  return true;
}

export function policyFor(policies: readonly JudgePolicy[], tool: string): JudgePolicy | undefined {
  return policies.find((p) => p.tool === tool);
}

/** Resolve the ask for a run. `undefined` = nothing to send (marker absent, or an empty input): the
 * policy abstains rather than ship the whole input. Linear string search, bounded slice. */
export function resolveAsk(ask: JudgeAsk, runInput: string | undefined): string | undefined {
  if ("literal" in ask) return ask.literal;
  if (!runInput) return undefined;
  const at = runInput.indexOf(ask.after);
  if (at < 0) return undefined;
  // The end marker is located on the ORIGINAL text (a scrub could consume the delimiter and
  // let what follows it through), then the bounded segment is scrubbed BEFORE the clip (a
  // secret cut by the clip would leave an unrecognizable prefix).
  const rest = runInput.slice(at + ask.after.length);
  let text: string;
  if (ask.until) {
    const stop = rest.indexOf(ask.until);
    if (stop < 0) text = scrubText(rest);
    else {
      // A registered secret may itself contain the end marker. Scrub a window past the
      // marker and cut at the first marker of the SCRUBBED text; if that differs from the
      // scrubbed segment cut on the original, a redaction crossed the boundary: abstain
      // rather than send a split secret or anything past the marker.
      const window = scrubText(rest.slice(0, stop + ask.until.length + ASK_CHARS));
      const cut = window.indexOf(ask.until);
      if (cut < 0) return undefined;
      text = window.slice(0, cut);
      if (text !== scrubText(rest.slice(0, stop))) return undefined;
    }
  } else text = scrubText(rest);
  text = cut(text.trim(), ASK_CHARS);
  return text ? text : undefined;
}

/** The ask for a run WITH the thread it continues: the current ask (required) preceded by the
 * earlier asks of the same session the policy allows, each extracted with the same markers,
 * oldest first, so a follow-up ("narrow to SF or NY") is judged against what it narrows. */
export function resolveThreadAsk(
  ask: JudgeAsk,
  runInput: string | undefined,
  priorInputs: readonly string[],
): string | undefined {
  const current = resolveAsk(ask, runInput);
  if (current === undefined) return undefined;
  // History rides only when the policy names BOTH markers: without `until` the operator has not
  // said where an ask ends, and a card's tail (token, routing) must never travel blind.
  if ("literal" in ask || !ask.thread || !ask.until) return current;
  // An EARLIER input is only ever used when both markers frame it: without the end marker the
  // extraction would run to the end of that card (its token and routing text included), which is
  // acceptable for the current ask the operator can see, never for history sent blind.
  const strict = (p: string) =>
    ask.until && !p.slice(p.indexOf(ask.after) + ask.after.length).includes(ask.until)
      ? undefined
      : resolveAsk(ask, p);
  const earlier = priorInputs
    .slice(-ask.thread)
    .map((p) => (p.includes(ask.after) ? strict(p) : undefined))
    .filter((p): p is string => p !== undefined);
  if (!earlier.length) return current;
  // The current ask always fits; history is trimmed oldest-first to what the cap leaves.
  // The latest ask is the one to judge against: earlier asks add context (what "the same, but
  // in London" continues), and a constraint the latest ask relaxes or widens no longer binds.
  const tail = `\nNow the user asks: ${current}\nJudge against the latest ask; earlier asks only add context, and any constraint the latest ask relaxes or widens no longer applies.`;
  const head = "Earlier in this conversation the user asked, in order:\n";
  let lines = earlier.map((p, i) => `${i + 1}. ${p}`);
  while (lines.length && head.length + lines.join("\n").length + tail.length > THREAD_ASK_CHARS)
    lines = lines.slice(1).map((l, i) => l.replace(/^\d+\. /, `${i + 1}. `));
  return lines.length ? `${head}${lines.join("\n")}${tail}` : current;
}

/** Tag mode: the verdict spliced into the HEAD of the original result string, right after its
 * opening brace, as a `_judge` key. A splice, never a re-serialization: every original byte of
 * the result survives (key order, number spelling, escapes), the rows stay where they were, and
 * the block names rows by index only. Refused (undefined) when the result is not one JSON
 * object, when it already carries `_judge`, or when the decision judged nothing. */
export const TAG_BLOCK_MAX = 8_000;

/** Fields a projected row lacks for a question: absent, dropped by the row cap, empty, or
 * clipped. Missing evidence is never a "no"; it makes the question undecidable for that row. */
export function incompleteFields(proj: Record<string, unknown>, fields: string[]): string[] {
  return fields.filter((f) => !presentIn(proj, f) || lostIn(proj, f));
}
/** The field is on the row and non-empty. */
const presentIn = (proj: Record<string, unknown>, f: string) => {
  const key = safeKey(f);
  if (!Object.hasOwn(proj, key)) return false;
  const v = proj[key];
  return !(v === null || v === "" || (Array.isArray(v) && v.length === 0));
};
/** Evidence was LOST in projection: clipped, or the field and everything after it dropped by
 * the row cap. Different from a field this tier never carries. Losing more evidence must never
 * turn an unknown into a rejection (codex): a row whose tail did not fit stays undecided for an
 * unnamed question, and the cure is a row cap that fits the rows, or questions that name the
 * fields they need. */
const lostIn = (proj: Record<string, unknown>, f: string) =>
  ((proj[CLIPPED_KEY] as string[] | undefined) ?? []).includes(f) ||
  (proj[TRUNCATED_KEY] === true && !Object.hasOwn(proj, safeKey(f)));

export type Verdict = { verdict: "match" | "reject" | "unknown"; missing: string[] };

/** THE verdict rule, shared by the standalone tool, tag mode and the required-fetch path. A
 * question that names fields needs every one of them whole. A question that names none reads
 * the whole row: it is undecided when the row carries no judged field at all, or when ANY
 * judged field was LOST in projection (clipped, or dropped by the row cap), because the lost
 * part may hold exactly the evidence asked about; a field this tier never carries is not lost.
 * `all` matches when every gated question is yes and none is undecided, rejects on any decided
 * no; `any` matches on one yes, rejects only when every gated question is a decided no.
 * Undecided = unknown, never a no. */
export type VerdictDef = Pick<JudgePolicy, "row_fields" | "questions" | "derive" | "checks">;

export function classifyRow(
  row: Record<string, unknown>,
  scores: Record<string, number>,
  def: VerdictDef,
  gate: readonly string[],
  mode: "all" | "any",
  thresholdOf: (q: string) => number,
  rejectOf: (q: string) => number = thresholdOf,
  now = Date.now(),
): Verdict {
  const judgeFields = def.row_fields;
  const proj = projectRow(row, judgeFields, def.derive, now);
  const derivedNames = Object.keys(def.derive ?? {});
  const incomplete = incompleteFields(proj, [...judgeFields, ...derivedNames]);
  const carried = judgeFields.filter((f) => presentIn(proj, f));
  const lost = judgeFields.filter((f) => lostIn(proj, f));
  const isCheck = (q: string) => !!def.checks && Object.hasOwn(def.checks, q);
  const checks = def.checks
    ? runChecks(row, deriveRow(row, def.derive ?? {}, now), def.checks, derivedNames)
    : {};
  const deps = (q: string) => {
    const named = namedFields(def.questions[q] as JudgeQuestion);
    if (named.length) return named;
    return carried.length === 0 ? [...judgeFields] : lost;
  };
  // Every gate resolves to pass | fail | unknown before combining: a check on its own terms; a
  // question is unknown when its evidence is incomplete, when the judge gave no score for it, or
  // when the score sits between the reject cutoff and the threshold.
  const state = (q: string): "pass" | "fail" | "unknown" => {
    if (isCheck(q)) return checks[q] ?? "unknown";
    if (deps(q).some((f) => incomplete.includes(f))) return "unknown";
    const s = scores[q];
    if (s === undefined) return "unknown";
    return s >= thresholdOf(q) ? "pass" : s < rejectOf(q) ? "fail" : "unknown";
  };
  const states = gate.map(state);
  let verdict: Verdict["verdict"];
  if (mode === "all")
    verdict = states.includes("fail") ? "reject" : states.includes("unknown") ? "unknown" : "match";
  else
    verdict = states.includes("pass") ? "match" : states.includes("unknown") ? "unknown" : "reject";
  const missing =
    verdict === "unknown"
      ? [
          ...new Set(
            gate
              .filter((q, i) => states[i] === "unknown" && !isCheck(q))
              .flatMap((q) => deps(q).filter((f) => incomplete.includes(f))),
          ),
        ]
      : [];
  return { verdict, missing };
}

export type TagOutcome =
  | { text: string; counts: { matched: number; rejected: number; unknown: number } }
  | { reason: "nothing" | "shape" | "cap" | "bulk" | "spill" };

/** `maxChars` bounds the head (what a cap keeps); `maxTotal` bounds the whole tagged result:
 * a page the producer sized to sit just under the result cap must not be pushed over it by the
 * splice, or the cap would elide rows in the middle, invisibly to the producer. */
export function tagResult(
  result: string,
  policy: JudgePolicy,
  d: Decision,
  maxChars = TAG_BLOCK_MAX,
  maxTotal = Number.POSITIVE_INFINITY,
  /** Why a filter policy is tagging instead (spill, bulk, cap): said in the block. */
  fallback?: string,
): TagOutcome {
  if (d.rows_judged === 0 || d.rows_in === 0 || (!policy.threshold && !policy.checks))
    return { reason: "nothing" };
  const open = result.indexOf("{");
  if (open < 0 || result.slice(0, open).trim() !== "" || !result.trimEnd().endsWith("}"))
    return { reason: "shape" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(result);
  } catch {
    return { reason: "shape" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return { reason: "shape" };
  if (Object.hasOwn(parsed, "_judge")) return { reason: "shape" };
  // The shared verdict rule on full-precision scores: the thresholded questions gate the row
  // under `all`, evidence checked per question, so a row the judge could not read is unknown.
  const th = policy.threshold ?? {};
  const combine = policy.combine;
  const mode: "all" | "any" = combine?.any ? "any" : "all";
  const gate = combine?.any ??
    combine?.all ?? [...Object.keys(th), ...Object.keys(policy.checks ?? {})];
  const rows = resolveRows(parsed, policy) ?? [];
  const matched: number[] = [];
  const rejected: number[] = [];
  const scored = new Set<number>();
  for (const [i, scores] of d.row_scores) {
    scored.add(i);
    const row = rows[i];
    const v = row
      ? classifyRow(
          row,
          scores,
          policy,
          gate,
          mode,
          (q) => th[q] ?? 0,
          (q) => policy.reject?.[q] ?? th[q] ?? 0,
          d.now,
        )
      : { verdict: "unknown" as const };
    if (v.verdict === "match") matched.push(i);
    else if (v.verdict === "reject") rejected.push(i);
    else scored.delete(i);
  }
  const unknown: number[] = [];
  for (let i = 0; i < d.rows_in; i++) if (!scored.has(i)) unknown.push(i);
  const block = {
    mode: "tag",
    policy: policy.name,
    ...(policy.threshold ? { threshold: policy.threshold } : {}),
    ...(policy.checks ? { checks: Object.keys(policy.checks) } : {}),
    ...(combine ? { combine } : {}),
    rows: d.rows_in,
    matched,
    rejected,
    unknown,
    note: `Verdict per row index (0-based) of the row list in this result, from a literal judge reading the row against the ask: matched = every thresholded question is probably yes, rejected = at least one is probably no, unknown = not judged (missing or clipped evidence, capped, or a judge error). The rows are untouched below. Read the matched rows; read an unknown row yourself; rejected rows stay available.${fallback ? ` (Rows were not removed: ${fallback}.)` : ""}`,
  };
  // The block must survive the result cap whole (it sits at the head, the cap keeps a head):
  // a page too large to tag within the bound is left untouched rather than tagged in part.
  const blockText = JSON.stringify(block);
  // Measured from the start of the result: whatever precedes the brace sits in the head too.
  if (open + 1 + blockText.length + 12 > maxChars) return { reason: "cap" };
  const rest = result.slice(open + 1);
  const empty = rest.trim() === "}";
  const text = `${result.slice(0, open + 1)}"_judge":${blockText}${empty ? "" : ","}${rest}`;
  if (text.length > maxTotal) return { reason: "cap" };
  return {
    text,
    counts: { matched: matched.length, rejected: rejected.length, unknown: unknown.length },
  };
}

// --- the wire ---

/** What a rejected row becomes in filter mode: a marker in its own slot, never a splice. A
 * producer that addresses rows by position (`output.data[3]`, `refs[k]`, resolved against its
 * stored, unfiltered copy) must find the same row at the same index after the judge ran. */
export const REMOVED_ROW = { _removed: "judge" } as const;

/** Filter mode: the same verdict as tag, and each rejected row of the one row list that resolved
 * (object rows or columnar tuples; the header untouched) is REPLACED IN PLACE by `REMOVED_ROW`,
 * so every index still names the row it named before. A bulk page is a positional contract (one
 * wrapper per requested id), so it is never filtered: the caller falls back to tag. Unknown rows
 * stay. The caller has already written the untouched result to `full` (an engine-owned file) or
 * does not call this at all. */
export function filterResult(
  result: string,
  policy: JudgePolicy,
  d: Decision,
  full: string,
  maxTotal = Number.POSITIVE_INFINITY,
): TagOutcome {
  if (d.rows_judged === 0 || d.rows_in === 0 || (!policy.threshold && !policy.checks))
    return { reason: "nothing" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(result);
  } catch {
    return { reason: "shape" };
  }
  if (!isObj(parsed) || Object.hasOwn(parsed, "_judge")) return { reason: "shape" };
  const at = resolveRowsAt(parsed, policy);
  if (!at) return { reason: "shape" };
  if (at.bulk) return { reason: "bulk" };
  // The slot that holds the list: `<parent>.<name>` or `<parent>.<name>[i]`; that one slot is
  // replaced and nothing else in the result moves.
  const segs = at.path.split(".");
  const lastSeg = /^([^[]+)((?:\[\d+\])*)$/.exec(segs.pop() ?? "");
  if (!lastSeg) return { reason: "shape" };
  const [, name, indices] = lastSeg;
  const parent = segs.length ? getPath(parsed, segs.join(".")) : parsed;
  let slot: { o: Record<string | number, unknown>; k: string | number } | undefined =
    isObj(parent) && Object.hasOwn(parent, name ?? "") ? { o: parent, k: name ?? "" } : undefined;
  for (const i of (indices ?? "").match(/\d+/g) ?? []) {
    const arr = slot ? slot.o[slot.k] : undefined;
    slot = Array.isArray(arr)
      ? { o: arr as unknown as Record<number, unknown>, k: Number(i) }
      : undefined;
  }
  if (!slot || slot.o[slot.k] !== at.source) return { reason: "shape" };
  const th = policy.threshold ?? {};
  const combine = policy.combine;
  const mode: "all" | "any" = combine?.any ? "any" : "all";
  const gate = combine?.any ??
    combine?.all ?? [...Object.keys(th), ...Object.keys(policy.checks ?? {})];
  const verdict = new Map<number, Verdict["verdict"]>();
  for (const [i, scores] of d.row_scores) {
    const row = at.rows[i];
    if (!row) continue;
    verdict.set(
      i,
      classifyRow(
        row,
        scores,
        policy,
        gate,
        mode,
        (q) => th[q] ?? 0,
        (q) => policy.reject?.[q] ?? th[q] ?? 0,
        d.now,
      ).verdict,
    );
  }
  const matched: number[] = [];
  const rejected: number[] = [];
  const unknown: number[] = [];
  for (let i = 0; i < at.source.length; i++) {
    const v = verdict.get(i);
    (v === "reject" ? rejected : v === "match" ? matched : unknown).push(i);
  }
  const block = {
    mode: "filter",
    policy: policy.name,
    ...(policy.threshold ? { threshold: policy.threshold } : {}),
    ...(policy.checks ? { checks: Object.keys(policy.checks) } : {}),
    ...(combine ? { combine } : {}),
    rows: at.source.length,
    kept: at.source.length - rejected.length,
    removed: rejected.length,
    matched,
    rejected,
    unknown,
    full,
    note: `Each row the judge rejected in the list at ${at.path} was replaced in place by ${JSON.stringify(REMOVED_ROW)}; every other row keeps its index, so a row is saved or read by the same path as before; unknown rows were kept; counts elsewhere in the result are unchanged; the untouched result is the file at full.`,
  };
  const out = at.source.slice();
  for (const i of rejected) out[i] = { ...REMOVED_ROW };
  slot.o[slot.k] = out;
  const text = JSON.stringify({ _judge: block, ...parsed });
  if (text.length > maxTotal) return { reason: "cap" };
  return {
    text,
    counts: { matched: matched.length, rejected: rejected.length, unknown: unknown.length },
  };
}

// --- state assembly ---

/** Resolve `a.b[2].c` on parsed JSON. Own properties only; never prototype segments (isPath). */
export function getPath(o: unknown, path: string): unknown {
  let cur: unknown = o;
  for (const seg of path.split(".")) {
    const m = /^([^[\]]*)((?:\[\d+\])*)$/.exec(seg);
    if (!m) return undefined;
    if (m[1]) {
      if (!isObj(cur) || !Object.hasOwn(cur, m[1])) return undefined;
      cur = cur[m[1]];
    }
    for (const idx of (m[2] ?? "").matchAll(/\[(\d+)\]/g)) {
      if (!Array.isArray(cur)) return undefined;
      cur = cur[Number(idx[1])];
    }
  }
  return cur;
}

/** The row list of a result: the first `rows` path that holds a non-empty array. Object rows
 * pass through; ARRAY rows (a columnar tier) are zipped with the column names found at
 * `columns` (or `<path>_columns`) into objects, so the allowlist can address them. Anything
 * else is not rows. */
export function resolveRows(
  parsed: unknown,
  policy: Pick<JudgePolicy, "rows" | "columns" | "bulk">,
): Record<string, unknown>[] | undefined {
  return resolveRowsAt(parsed, policy)?.rows;
}

/** The row list AND where it came from: the path that resolved (the first non-empty array; the
 * paths are alternatives), the original elements in order, and the normalized rows, same length.
 * Filtering edits `source` at `path` and nothing else. */
export function resolveRowsAt(
  parsed: unknown,
  policy: Pick<JudgePolicy, "rows" | "columns" | "bulk">,
): { path: string; source: unknown[]; rows: Record<string, unknown>[]; bulk: boolean } | undefined {
  const bulk = policy.bulk !== undefined && !!getPath(parsed, policy.bulk);
  for (const path of policy.rows) {
    const found = getPath(parsed, path);
    if (!Array.isArray(found) || !found.length) continue;
    const arr = bulk ? found.map(unwrapMatches) : found;
    if (arr.every(isObj))
      return { path, source: found, rows: arr as Record<string, unknown>[], bulk };
    if (!arr.every((r) => Array.isArray(r) || isEmptyObj(r))) return undefined;
    const cols = getPath(parsed, policy.columns ?? `${path}_columns`);
    if (!Array.isArray(cols) || !cols.length || !cols.every((c) => typeof c === "string"))
      return undefined;
    const names = cols as string[];
    const rows = arr.map((r) => {
      const o: Record<string, unknown> = {};
      if (Array.isArray(r))
        names.forEach((n, i) => {
          if (i < r.length && isIdent(n)) o[n] = r[i];
        });
      return o;
    });
    return { path, source: found, rows, bulk };
  }
  return undefined;
}

const clip = (s: string, n: number) => (s.length <= n ? s : `${cut(s, n)}…`);
/** Every string that leaves the box goes through here: scrub FIRST (a secret split by a clip
 * would survive a whole-state scrub), then bound. */
const leaf = (s: string, n: number) => clip(scrubText(s), n);
const WALK_DEPTH = 6;
const WALK_NODES = 400;
/** Scrub every string leaf of a decoded value, bounded in depth and size, and serialize. JSON
 * escaping puts a word character before a secret that follows a newline, so a scrub over the
 * serialized text misses it; the leaves are scrubbed decoded, then the text is scrubbed again. */
function scrubDeep(v: unknown, budget: { nodes: number; omitted: boolean }, depth = 0): unknown {
  if (--budget.nodes < 0 || depth > WALK_DEPTH) {
    budget.omitted = true;
    return "[omitted]";
  }
  if (typeof v === "string") return scrubText(v);
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) {
    const out: unknown[] = [];
    if (v.length > ARRAY_ITEMS) budget.omitted = true;
    for (const x of v.slice(0, ARRAY_ITEMS)) {
      if (budget.nodes <= 0) {
        budget.omitted = true;
        out.push("[omitted]");
        break;
      }
      out.push(scrubDeep(x, budget, depth + 1));
    }
    return out;
  }
  const out: Record<string, unknown> = {};
  for (const k in v) {
    if (!Object.hasOwn(v, k)) continue;
    // Stop ENUMERATING when the budget is spent: a 3,000-key object must not be walked,
    // scrubbed and serialized whole (the walk is synchronous and blocks every lane).
    if (budget.nodes <= 0) {
      budget.omitted = true;
      out["[omitted]"] = true;
      break;
    }
    out[scrubText(k)] = scrubDeep((v as Record<string, unknown>)[k], budget, depth + 1);
  }
  return out;
}
/** A nested value as scrubbed, bounded JSON text; `clipped` is set when anything was omitted
 * on the way (depth, node budget, array length) or the text itself was clipped. */
const nested = (v: unknown, n: number, clipped: { yes: boolean }) => {
  const budget = { nodes: WALK_NODES, omitted: false };
  const text = JSON.stringify(scrubDeep(v, budget)) ?? "";
  if (budget.omitted || text.length > n) clipped.yes = true;
  return leaf(text, n);
};

/** Bound one field's value: scalars as-is (strings scrubbed + clipped), arrays to a few clipped
 * items, objects to a clipped JSON string. Nothing nested rides unbounded or unscrubbed. */
function boundValue(v: unknown, clipped: { yes: boolean }): unknown {
  if (v === null || typeof v === "number" || typeof v === "boolean") return v;
  if (typeof v === "string") {
    if (v.length > LEAF_CHARS) clipped.yes = true;
    return leaf(v, LEAF_CHARS);
  }
  if (Array.isArray(v)) {
    if (v.length > ARRAY_ITEMS) clipped.yes = true;
    return v.slice(0, ARRAY_ITEMS).map((x) => {
      if (typeof x === "string") {
        if (x.length > ITEM_CHARS) clipped.yes = true;
        return leaf(x, ITEM_CHARS);
      }
      if (typeof x === "number" || typeof x === "boolean" || x === null) return x;
      return nested(x, ITEM_CHARS, clipped);
    });
  }
  if (typeof v === "object") return nested(v, LEAF_CHARS, clipped);
  return undefined;
}

/** The key a field takes in the projected state: a dot path flattened so a question can name it
 * as `rows[i].<key>` (Jev reads backticked dot paths; a literal dot in a key would not resolve). */
export const safeKey = (f: string) => f.replace(/\[(\d+)\]/g, "_$1").replace(/\./g, "_");
/** Fields that would share one flattened key (`person.name` and `person_name`): refused, or a
 * question could not know which it reads. Returns the colliding pairs, empty when none. */
export function keyCollisions(fields: readonly string[]): string[] {
  const seen = new Map<string, string>();
  const out: string[] = [];
  for (const f of fields) {
    const k = safeKey(f);
    const other = seen.get(k);
    if (other !== undefined && other !== f) out.push(`${other} / ${f}`);
    seen.set(k, f);
  }
  return out;
}
/** Engine-authored keys on a projected row; never a field name. */
export const TRUNCATED_KEY = "_truncated";
export const CLIPPED_KEY = "_clipped";

/** The projected row the judge sees: the allowlisted fields, each bounded, the whole under ROW_CHARS. */
export function projectRow(
  row: Record<string, unknown>,
  fields: readonly string[],
  derive?: Derive,
  now = Date.now(),
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const clipped: string[] = [];
  let size = 2;
  for (const f of fields) {
    const c = { yes: false };
    const v = boundValue(getPath(row, f), c);
    if (v === undefined) continue;
    const key = safeKey(f);
    const s = JSON.stringify(v).length + key.length + 4;
    if (size + s > ROW_CHARS) {
      out[TRUNCATED_KEY] = true; // this field and every later one were dropped whole
      break;
    }
    out[key] = v;
    if (c.yes) clipped.push(f);
    size += s;
  }
  if (clipped.length) out[CLIPPED_KEY] = clipped;
  // Derived values are computed from the FULL row, so they hold even when the row was clipped.
  if (derive) Object.assign(out, deriveRow(row, derive, now));
  return out;
}

/** The fields a question names (`row.<path>`) in its instructions AND its criteria. */
export function namedFields(q: JudgeQuestion): string[] {
  const texts = [
    q.instructions,
    ...Object.values(q.criteria ?? {}).filter((c): c is string => typeof c === "string"),
  ];
  return [
    ...new Set(texts.flatMap((t) => [...t.matchAll(/`row\.([^`]+)`/g)].map((m) => m[1] ?? ""))),
  ];
}

/** Bind `row` and `row.<path>` in a question to batch row `j`, with the path flattened the way
 * `projectRow` keys it. */
export function bindRow(text: string, j: number): string {
  return text.replace(/`row(?:\.([^`]*))?`/g, (_m, p?: string) =>
    p ? `\`rows[${j}].${safeKey(p)}\`` : `\`rows[${j}]\``,
  );
}

/** The exact size of the requests a policy would send for these rows: what the spend
 * reservation is based on. Character count of state + questions per batch, summed. */
export function outboundChars(
  policy: JudgePolicy,
  ask: string,
  rows: Record<string, unknown>[],
): number {
  let chars = 0;
  for (let i = 0; i < rows.length; i += policy.batch) {
    const req = buildRequest(policy, ask, rows.slice(i, i + policy.batch));
    chars += JSON.stringify(req).length;
  }
  return chars;
}

/** What the requests for these rows would cost: every batch as it would be built, each priced by
 * the provider on its own size and question count (a reply grows with rows × questions). */
export function estimateOutbound(
  provider: Pick<JudgeProvider, "estimateUsd">,
  policy: JudgePolicy,
  ask: string,
  rows: Record<string, unknown>[],
): number {
  if (!Object.keys(policy.questions).length) return 0; // checks-only: nothing is sent
  let usd = 0;
  for (let i = 0; i < rows.length; i += policy.batch) {
    const req = buildRequest(policy, ask, rows.slice(i, i + policy.batch));
    const v = provider.estimateUsd(JSON.stringify(req).length, Object.keys(req.questions).length);
    if (Number.isFinite(v) && v > 0) usd += v;
  }
  return usd;
}

/** A policy with `kind` judges a result only when the declared kind is exactly the expected one;
 * a missing or foreign declaration is a skip. Shared by the lane, the reserve estimate and the
 * CLI so all three agree before anything is sized or sent. */
export function kindMatches(policy: Pick<JudgePolicy, "kind">, parsed: unknown): boolean {
  return !policy.kind || getPath(parsed, policy.kind.path) === policy.kind.is;
}

/** Indices of the rows the judge would actually see: a row on which no `row_field` resolves would
 * reach it as `{}` and come back with a score about nothing, so it abstains unsent. */
export function liveRows(
  policy: Pick<JudgePolicy, "row_fields">,
  rows: readonly unknown[],
): number[] {
  const live: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] as Record<string, unknown>;
    if (policy.row_fields.some((f) => getPath(r, f) !== undefined)) live.push(i);
  }
  return live;
}

/** The question id the engine generates per row: `<question>__<row index in batch>`. */
export const qid = (name: string, j: number) => `${name}__${j}`;

/** Build one batch for a slice of rows: projected rows, the scrubbed ask, and every question
 * bound to each row (`row` in an instruction becomes `rows[j]`). */
export function buildRequest(
  policy: JudgePolicy,
  ask: string,
  rows: Record<string, unknown>[],
  now = Date.now(),
): JudgeBatch {
  const questions: Record<string, JudgeQuestion> = {};
  for (let j = 0; j < rows.length; j++)
    for (const [qn, q] of Object.entries(policy.questions))
      questions[qid(qn, j)] = {
        // The text is scrubbed like every other string that leaves the box (questions can be
        // agent-authored via the tool).
        instructions: bindRow(scrubText(q.instructions), j),
        ...(q.criteria
          ? {
              criteria: Object.fromEntries(
                Object.entries(q.criteria).map(([k, v]) => [
                  k,
                  typeof v === "string" ? bindRow(scrubText(v), j) : v,
                ]),
              ),
            }
          : {}),
      };
  return {
    ask: scrubPhones(scrubText(ask)),
    rows: rows.map((r) => {
      const out = projectRow(r, policy.row_fields, policy.derive, now);
      const names = policy.redact_names?.length ? nameTokens(r, policy.redact_names) : [];
      return names.length ? (redactNamesDeep(out, names) as Record<string, unknown>) : out;
    }),
    questions,
  };
}

// --- the lane ---

export type JudgeLaneConfig = {
  policies: JudgePolicy[];
  provider: JudgeProvider;
  now?: () => number;
};

export type Decision = {
  policy: string;
  mode: JudgePolicy["mode"];
  tool: string;
  call_id: string;
  rows_in: number;
  rows_judged: number;
  rows_abstained: number;
  /** Rows on which no `row_field` resolved: they would reach the judge as `{}` and come back
   * with a score about nothing (seen live: a columnar tier wrapping each row one level deeper
   * than its `_columns` header said). Never sent; counted inside rows_abstained. */
  rows_empty: number;
  /** Rows past `max_rows`, never sent. rows_in = judged + abstained + capped. */
  rows_capped: number;
  /** Rows that a `filter` mode would have moved out (below EVERY threshold). */
  rows_would_filter: number;
  /** Why rows were left alone: not JSON / path not an array of objects, no ask, cooldown, the cap,
   * the deadline (or the run's cancellation). */
  skipped?: "shape" | "no_ask" | "cooldown" | "max_rows" | "deadline" | "empty" | "kind" | "budget";
  /** Per-row scores for the first thresholded (else first) question: `[row index, noul]`. */
  scores: [number, number][];
  /** Every question's score per judged row, for the tool's combine step. Local only. */
  row_scores: [number, Record<string, number>][];
  p10?: number;
  p50?: number;
  calls: number;
  /** Metered spend: tokens the provider reported, priced. */
  cost_usd: number;
  /** What the run is charged: metered spend plus a conservative estimate for every request
   * that was dispatched and failed ambiguously (a timeout after send may still have billed). */
  charged_usd: number;
  input_tokens: number;
  latency_ms: number;
  model: string;
  /** The one clock of this judgment: derive and checks read it at request time and at verdict
   * time, so a tenure computed for the judge is the tenure the classifier sees. */
  now: number;
};

export type CallAttrs = Record<string, unknown>;

type Waiter = { resolve: () => void; cancel: () => void };

/** Process-wide state: the in-flight bound and the failure cooldown, shared by every run. */
export class JudgeLane {
  readonly policies: JudgePolicy[];
  private inFlight = 0;
  private waiters: Waiter[] = [];
  private failures = 0;
  private cooldownUntil = 0;
  private readonly cfg: JudgeLaneConfig;
  /** The configured judge model, stamped into recipes as provenance. */
  get model(): string {
    return this.cfg.provider.model;
  }
  get provider(): JudgeProvider["kind"] {
    return this.cfg.provider.kind;
  }
  /** What judging these rows under this policy may cost, for the reservation. */
  estimate(policy: JudgePolicy, ask: string, rows: Record<string, unknown>[]): number {
    return estimateOutbound(this.cfg.provider, policy, ask, rows);
  }
  constructor(cfg: JudgeLaneConfig) {
    this.cfg = cfg;
    this.policies = cfg.policies;
  }

  policyFor(tool: string): JudgePolicy | undefined {
    return policyFor(this.policies, tool);
  }

  private now(): number {
    return this.cfg.now ? this.cfg.now() : Date.now();
  }

  /** Take a slot, or give up when the deadline or the cancellation arrives first. A released slot
   * is handed straight to the next waiter (never decremented and re-taken), so the bound cannot
   * be barged. */
  private acquire(deadline: number, signal: AbortSignal): Promise<boolean> {
    if (this.inFlight < CONCURRENCY) {
      this.inFlight++;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const waiter: Waiter = { resolve: () => resolve(true), cancel: () => resolve(false) };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal.removeEventListener("abort", giveUp);
      };
      function giveUp() {
        cleanup();
        const i = self.waiters.indexOf(waiter);
        if (i < 0) return;
        self.waiters.splice(i, 1);
        waiter.cancel();
      }
      const self = this;
      timer = setTimeout(giveUp, Math.max(0, deadline - this.now()));
      signal.addEventListener("abort", giveUp, { once: true });
      const granted = waiter.resolve;
      waiter.resolve = () => {
        cleanup();
        granted();
      };
      this.waiters.push(waiter);
    });
  }
  private release(): void {
    const next = this.waiters.shift();
    if (next)
      next.resolve(); // the slot passes hands; inFlight is unchanged
    else this.inFlight--;
  }

  /** Judge one tool result in shadow. Never throws; never changes the result. */
  async judge(
    policy: JudgePolicy,
    input: {
      result: string;
      runInput: string | undefined;
      /** Earlier runs' inputs in the same thread, oldest first (the engine supplies them). */
      priorInputs?: readonly string[];
      callId: string;
      deadlineMs?: number;
      /** The run's cancellation; an aborted run stops judging at the next request. */
      signal?: AbortSignal;
      /** Rows already resolved by the caller (the `judge` tool); `result` is then ignored. */
      rows?: Record<string, unknown>[];
    },
    onCall: (attrs: CallAttrs) => void,
  ): Promise<Decision> {
    // A telemetry callback that throws must not lose a row's accounting: it is isolated here,
    // and the caller's failure is its own problem.
    const emit = (attrs: CallAttrs) => {
      try {
        onCall(attrs);
      } catch {
        /* observational only */
      }
    };
    const d: Decision = {
      policy: policy.name,
      mode: policy.mode,
      tool: policy.tool,
      call_id: input.callId,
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
      model: this.cfg.provider.model,
      now: this.now(),
    };
    const ask = resolveThreadAsk(policy.ask, input.runInput, input.priorInputs ?? []);
    if (ask === undefined && !policy.checks) return { ...d, skipped: "no_ask" };
    let rows = input.rows;
    if (!rows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(input.result);
      } catch {
        return { ...d, skipped: "shape" };
      }
      rows = resolveRows(parsed, policy);
      // Not the kind this policy judges (or undeclared): nobody to judge, no request. Checked
      // once rows exist: a row-less page (a count stage) stays "shape", whatever it declares.
      if (rows?.length && !kindMatches(policy, parsed))
        return { ...d, rows_in: rows.length, rows_abstained: rows.length, skipped: "kind" };
    }
    if (!rows || !rows.length) return { ...d, skipped: "shape" };
    d.rows_in = rows.length;
    if (rows.length > policy.max_rows) {
      d.skipped = "max_rows";
      d.rows_capped = rows.length - policy.max_rows;
    }
    const judged = rows.slice(0, policy.max_rows);
    // Unknown is never a score: a row none of whose fields resolve abstains here, unsent.
    const live = liveRows(policy, judged);
    d.rows_empty = judged.length - live.length;
    d.rows_abstained += d.rows_empty;
    if (d.rows_empty && !live.length) d.skipped = d.skipped ?? "empty";
    const key = policy.threshold
      ? Object.keys(policy.threshold)[0]
      : Object.keys(policy.questions)[0];
    // A row the judge could not score is still decided by the checks when there are any: the
    // checks never depend on the provider. Without checks it abstains.
    const settle = (indices: readonly number[], why?: Decision["skipped"]) => {
      for (const i of indices) {
        if (policy.checks) {
          d.rows_judged++;
          d.row_scores.push([i, {}]);
        } else d.rows_abstained++;
      }
      if (why) d.skipped = d.skipped ?? why;
    };
    // Nothing to ask, or nothing to ask WITH: the checks carry what verdict they can.
    if (!Object.keys(policy.questions).length) {
      settle(live);
      return d;
    }
    if (ask === undefined) {
      settle(live, "no_ask");
      return d;
    }
    if (this.now() < this.cooldownUntil) {
      settle(live, "cooldown");
      return d;
    }
    const deadline = this.now() + (input.deadlineMs ?? RESULT_DEADLINE_MS);
    const batches: number[][] = [];
    for (let i = 0; i < live.length; i += policy.batch)
      batches.push(live.slice(i, i + policy.batch));
    let next = 0;
    const t0 = performance.now();
    // One cancellation for the whole result: the deadline and the run's own signal both trip it,
    // and it reaches every in-flight request AND every slot wait.
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    if (input.signal?.aborted) ac.abort();
    input.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(onAbort, Math.max(0, deadline - this.now()));
    const halted = (): Decision["skipped"] | undefined =>
      ac.signal.aborted || this.now() >= deadline
        ? "deadline"
        : this.now() < this.cooldownUntil
          ? "cooldown"
          : undefined;
    const worker = async () => {
      while (next < batches.length) {
        const idx = batches[next++] ?? [];
        const slice = idx.map((i) => judged[i] as Record<string, unknown>);
        // Checked before waiting for a slot AND after getting one: a slot that arrives past the
        // deadline, or once the lane cooled down, is not a licence to send.
        const before = halted();
        if (before) {
          settle(idx, before);
          continue;
        }
        if (!(await this.acquire(deadline, ac.signal))) {
          settle(idx, "deadline");
          continue;
        }
        let r: JudgeResult | undefined;
        let req: JudgeBatch = { ask: "", rows: [], questions: {} };
        try {
          const after = halted();
          if (after) settle(idx, after);
          else {
            // Projection or the client can throw on a pathological row (a stringify past the
            // stack, a broken fetch implementation); that batch abstains, the loop goes on.
            req = buildRequest(policy, ask, slice, d.now);
            r = await this.cfg.provider.client(req, ac.signal);
          }
        } catch {
          settle(idx, "shape");
        } finally {
          this.release();
        }
        if (!r) continue;
        d.calls++;
        if (!r.ok) {
          settle(idx);
          // Our own cancellation (deadline or the run's signal) is not an endpoint failure and
          // must not cool the lane down for every other run.
          const ours = r.class === "timeout" && ac.signal.aborted;
          if (ours) d.skipped = d.skipped ?? "deadline";
          // A refused request (a 4xx about what we sent) is about this batch, not the endpoint:
          // it would fail again on retry and says nothing about the next batch. Counting it
          // paused the lane on three bad batches and blanked every healthy result behind them.
          else if (r.class !== "request" && ++this.failures >= COOLDOWN_AFTER)
            this.cooldownUntil = this.now() + COOLDOWN_MS;
          // Dispatched and not answered, whoever cut it (the endpoint, or our own deadline): the
          // provider may have billed the input. Charge the estimate so nothing judges for free.
          if (r.class === "timeout" || r.class === "transient")
            d.charged_usd += Math.max(
              0,
              this.cfg.provider.estimateUsd(
                JSON.stringify(req).length,
                Object.keys(req.questions).length,
              ) || 0,
            );
          emit({
            policy: policy.name,
            mode: policy.mode,
            provider: this.cfg.provider.kind,
            rows: slice.length,
            latency_ms: r.latencyMs,
            status: "error",
            "error.class": r.class,
            ...(r.status ? { http_status: r.status } : {}),
            ...(r.code ? { "error.code": r.code } : {}),
            request_chars: JSON.stringify(req).length,
            "error.message": r.error,
          });
          continue;
        }
        this.failures = 0;
        const cost = Number.isFinite(r.costUsd) && r.costUsd > 0 ? r.costUsd : 0;
        d.cost_usd += cost;
        d.charged_usd += cost;
        d.input_tokens += r.inputTokens;
        d.model = r.model;
        emit({
          policy: policy.name,
          mode: policy.mode,
          provider: this.cfg.provider.kind,
          rows: slice.length,
          latency_ms: r.latencyMs,
          status: "ok",
          input_tokens: r.inputTokens,
          cost_usd: cost,
          model: r.model,
          ...(r.modelMatched !== undefined ? { model_matched: r.modelMatched } : {}),
        });
        for (let j = 0; j < slice.length; j++) {
          // A question the provider left unanswered stays unknown for this row; the answered
          // ones still count (the classifier decides per question, never from a missing score).
          const scores: Record<string, number> = {};
          for (const qn of Object.keys(policy.questions)) {
            const p = r.scores[qid(qn, j)];
            if (p !== undefined) scores[qn] = p;
          }
          const at = idx[j] ?? 0;
          if (!Object.keys(scores).length) {
            settle([at]);
            continue;
          }
          d.rows_judged++;
          const first = scores[key ?? ""];
          if (first !== undefined) d.scores.push([at, round3(first)]);
          d.row_scores.push([at, scores]);
          const th = policy.threshold;
          if (
            th &&
            Object.keys(th).every((k) => scores[k] !== undefined && (scores[k] ?? 1) < (th[k] ?? 0))
          )
            d.rows_would_filter++;
        }
      }
    };
    try {
      // allSettled: a worker can no longer throw, but nothing may ever return before every
      // sibling has settled (a request that outlives the run would bill after finalization).
      const settled = await Promise.allSettled(
        Array.from({ length: Math.min(CONCURRENCY, batches.length) }, worker),
      );
      // A worker cannot throw by construction; if one ever does, the rows it never reached
      // are still accounted for rather than vanishing from the counts.
      if (settled.some((w) => w.status === "rejected")) {
        const seen = d.rows_judged + d.rows_abstained;
        if (seen < judged.length) {
          d.rows_abstained += judged.length - seen;
          d.skipped = d.skipped ?? "shape";
        }
      }
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
    }
    if (ac.signal.aborted && d.rows_abstained > 0) d.skipped = d.skipped ?? "deadline";
    d.latency_ms = Math.round(performance.now() - t0);
    if (d.scores.length) {
      const s = d.scores.map((x) => x[1]).sort((a, b) => a - b);
      d.p10 = s[Math.floor(s.length * 0.1)];
      d.p50 = s[Math.floor(s.length * 0.5)];
    }
    return d;
  }
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;
