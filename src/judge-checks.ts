// Function-based evaluation beside the judge (docs/spec-judge-generic.md §3). `derive` computes
// values the judge is bad at (tenure in months, counts, lengths, sums) from the full row BEFORE
// projection, so the judge reads `tenure_months: 14` instead of doing date arithmetic. `checks`
// are boolean rules over source and derived values that need no judge at all. Every operation is
// pure and bounded; anything missing or malformed is unknown, never a no.
import { getPath } from "./judge";

export type DeriveOp =
  | { months_between: [string, string] }
  | { days_between: [string, string] }
  | { len: string }
  | { sum: string };
export type Derive = Record<string, DeriveOp>;

export type CheckOp =
  | { lt: [string, number] }
  | { lte: [string, number] }
  | { gt: [string, number] }
  | { gte: [string, number] }
  | { eq: [string, string | number | boolean] }
  | { ne: [string, string | number | boolean] }
  | { in: [string, (string | number)[]] }
  | { exists: string };
export type Checks = Record<string, CheckOp>;
export type CheckState = "pass" | "fail" | "unknown";

export const DERIVE_MAX = 16;
export const CHECKS_MAX = 16;
/** Elements a derive walks before it gives up (unknown), so a hostile row cannot buy CPU. */
const ARRAY_MAX = 1_000;
const STRING_MAX = 100_000;
/** A date endpoint may be a field or the evaluation's clock. */
export const NOW = "now";

const DERIVE_OPS = new Set(["months_between", "days_between", "len", "sum"]);
const CHECK_OPS = new Set(["lt", "lte", "gt", "gte", "eq", "ne", "in", "exists"]);
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const RESERVED = /^(__proto__|constructor|prototype)$/;
const isIdent = (s: string) => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(s) && !RESERVED.test(s);
const isRef = (v: unknown): v is string =>
  typeof v === "string" &&
  /^[A-Za-z_][\w-]*(?:\[\d+\])?(?:\.[A-Za-z_][\w-]*(?:\[\d+\])?)*$/.test(v);
const isPrim = (v: unknown): v is string | number | boolean =>
  typeof v === "string" || (typeof v === "number" && Number.isFinite(v)) || typeof v === "boolean";

/** Structural parse of a `derive` block: names are identifiers, each entry exactly one known
 * operation with its arguments in shape. Field references are validated by the caller against
 * the fields it may read (`refsOf`). */
export function parseDerive(v: unknown, at: (m: string) => Error = (m) => new Error(m)): Derive {
  if (!isObj(v) || !Object.keys(v).length) throw at("derive must be a non-empty object");
  if (Object.keys(v).length > DERIVE_MAX) throw at(`derive: at most ${DERIVE_MAX} values`);
  const out: Derive = {};
  for (const [name, op] of Object.entries(v)) {
    // Leading underscores are the engine's (`_clipped`, `_truncated` ride the projected row).
    if (!isIdent(name) || name.startsWith("_"))
      throw at(`derive "${name}" must be an identifier not starting with _`);
    const key = isObj(op) && Object.keys(op).length === 1 ? Object.keys(op)[0] : undefined;
    if (!key || !DERIVE_OPS.has(key))
      throw at(`derive "${name}" must be one of ${[...DERIVE_OPS].join(", ")}`);
    const arg = (op as Record<string, unknown>)[key];
    if (key === "months_between" || key === "days_between") {
      const ok = Array.isArray(arg) && arg.length === 2 && arg.every((a) => a === NOW || isRef(a));
      if (!ok) throw at(`derive "${name}": ${key} takes [field | "now", field | "now"]`);
      if (arg[0] === NOW && arg[1] === NOW) throw at(`derive "${name}": both endpoints are now`);
    } else if (!isRef(arg)) throw at(`derive "${name}": ${key} takes a field name`);
    out[name] = { [key]: arg } as DeriveOp;
  }
  return out;
}

export function parseChecks(v: unknown, at: (m: string) => Error = (m) => new Error(m)): Checks {
  if (!isObj(v) || !Object.keys(v).length) throw at("checks must be a non-empty object");
  if (Object.keys(v).length > CHECKS_MAX) throw at(`checks: at most ${CHECKS_MAX} rules`);
  const out: Checks = {};
  for (const [name, op] of Object.entries(v)) {
    if (!isIdent(name)) throw at(`check "${name}" must be an identifier`);
    const key = isObj(op) && Object.keys(op).length === 1 ? Object.keys(op)[0] : undefined;
    if (!key || !CHECK_OPS.has(key))
      throw at(`check "${name}" must be one of ${[...CHECK_OPS].join(", ")}`);
    const arg = (op as Record<string, unknown>)[key];
    if (key === "exists") {
      if (!isRef(arg)) throw at(`check "${name}": exists takes a field name`);
    } else {
      if (!Array.isArray(arg) || arg.length !== 2 || !isRef(arg[0]))
        throw at(`check "${name}": ${key} takes [field, value]`);
      const rhs = arg[1];
      if (key === "in") {
        if (!Array.isArray(rhs) || !rhs.length || rhs.length > 200 || !rhs.every(isPrim))
          throw at(`check "${name}": in takes [field, [values]]`);
      } else if (key === "eq" || key === "ne") {
        if (!isPrim(rhs)) throw at(`check "${name}": ${key} takes [field, string|number|boolean]`);
      } else if (typeof rhs !== "number" || !Number.isFinite(rhs))
        throw at(`check "${name}": ${key} takes [field, number]`);
    }
    out[name] = { [key]: arg } as CheckOp;
  }
  return out;
}

/** Every SOURCE field a derive or check reads. A derive reads source fields only (no derive
 * of a derive); `now` is a clock, not a field, and only in a date endpoint. A check may read a
 * derived name, which is not a source field. */
export function refsOf(derive: Derive | undefined, checks: Checks | undefined): string[] {
  const refs = new Set<string>();
  const derived = new Set(Object.keys(derive ?? {}));
  for (const op of Object.values(derive ?? {})) {
    const [key, arg] = Object.entries(op)[0] as [string, unknown];
    if (key === "months_between" || key === "days_between") {
      for (const a of arg as string[]) if (a !== NOW) refs.add(a);
    } else refs.add(arg as string);
  }
  for (const op of Object.values(checks ?? {})) {
    const [key, arg] = Object.entries(op)[0] as [string, unknown];
    const r = (key === "exists" ? arg : (arg as unknown[])[0]) as string;
    if (!derived.has(r)) refs.add(r);
  }
  return [...refs];
}

// --- evaluation ---

/** A calendar date at the precision the text carries: `YYYY-MM-DD`, `YYYY-MM`, or epoch ms
 * (a finite number). `YYYY` alone carries no month and is not a date here; an impossible
 * calendar date is not a date either (no rollover). */
function parseDate(v: unknown): { y: number; m: number; d?: number } | undefined {
  if (typeof v === "number" && Number.isFinite(v) && Math.abs(v) < 8.64e15) {
    const t = new Date(v);
    return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
  }
  if (typeof v !== "string") return undefined;
  const m =
    /^(\d{4})-(\d{2})(?:-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|([+-])(\d{2}):(\d{2}))?)?)?$/.exec(
      v.trim(),
    );
  if (!m) return undefined;
  // A time that is present must be a real time; the date is what we keep.
  const [hh, mm, ss, , oh, om] = [m[4], m[5], m[6], m[7], m[8], m[9]].map((x) =>
    x === undefined ? undefined : Number(x),
  );
  if (
    (hh !== undefined && hh > 23) ||
    (mm !== undefined && mm > 59) ||
    (ss !== undefined && ss > 59)
  )
    return undefined;
  if ((oh !== undefined && oh > 14) || (om !== undefined && om > 59)) return undefined;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = m[3] === undefined ? undefined : Number(m[3]);
  if (mo < 1 || mo > 12) return undefined;
  if (d !== undefined && (d < 1 || d > new Date(Date.UTC(y, mo, 0)).getUTCDate())) return undefined;
  return { y, m: mo, ...(d !== undefined ? { d } : {}) };
}

/** Compute every derived value from the FULL row (before projection clips anything). A value
 * that cannot be computed is absent, never a placeholder. A span ending before it starts is bad
 * data, not a negative tenure: absent. */
export function deriveRow(
  row: Record<string, unknown>,
  derive: Derive,
  now: number,
): Record<string, number> {
  const out: Record<string, number> = {};
  const endpoint = (r: string) => (r === NOW ? now : getPath(row, r));
  for (const [name, op] of Object.entries(derive)) {
    let v: number | undefined;
    if ("months_between" in op || "days_between" in op) {
      const [a, b] = "months_between" in op ? op.months_between : op.days_between;
      const da = parseDate(endpoint(a));
      const db = parseDate(endpoint(b));
      if (!da || !db) continue;
      // Order is checked at the finest precision both carry: a span that ends before it starts
      // is bad data, not a negative or zero tenure.
      const ord =
        da.d !== undefined && db.d !== undefined
          ? Date.UTC(db.y, db.m - 1, db.d) - Date.UTC(da.y, da.m - 1, da.d)
          : (db.y - da.y) * 12 + (db.m - da.m);
      if (ord < 0) continue;
      if ("months_between" in op) v = (db.y - da.y) * 12 + (db.m - da.m);
      else if (da.d !== undefined && db.d !== undefined) v = Math.floor(ord / 864e5);
    } else if ("len" in op) {
      const x = getPath(row, op.len);
      if (typeof x === "string" && x.length <= STRING_MAX)
        v = [...x].length; // code points
      else if (Array.isArray(x) && x.length <= ARRAY_MAX) v = x.length;
    } else {
      const x = getPath(row, op.sum);
      if (Array.isArray(x) && x.length <= ARRAY_MAX && x.every((n) => typeof n === "number"))
        v = x.reduce((s: number, n: number) => s + n, 0);
      if (v !== undefined && !Number.isFinite(v)) v = undefined;
    }
    if (v !== undefined) out[name] = v;
  }
  return out;
}

/** Evaluate every check on a row and its derived values. A declared derived name reads ONLY the
 * derived result (a derive that could not compute is undefined, never the row's own field of
 * that name). A missing or mistyped operand is unknown; `exists` fails only on a value that is
 * present and empty (null or ""), since an undefined value is missing evidence like any other. */
export function runChecks(
  row: Record<string, unknown>,
  derived: Record<string, number>,
  checks: Checks,
  declared: Iterable<string> = Object.keys(derived),
): Record<string, CheckState> {
  const out: Record<string, CheckState> = {};
  const names = new Set(declared);
  const read = (r: string) => (names.has(r) ? derived[r] : getPath(row, r));
  for (const [name, op] of Object.entries(checks)) {
    const [key, arg] = Object.entries(op)[0] as [string, unknown];
    let s: CheckState = "unknown";
    if (key === "exists") {
      const v = read(arg as string);
      s = v === undefined ? "unknown" : v === null || v === "" ? "fail" : "pass";
    } else {
      const [ref, rhs] = arg as [string, unknown];
      const v = read(ref);
      if (key === "in")
        s = isPrim(v) ? ((rhs as unknown[]).includes(v) ? "pass" : "fail") : "unknown";
      else if (key === "eq" || key === "ne") {
        if (isPrim(v) && typeof v === typeof rhs)
          s = (v === rhs) === (key === "eq") ? "pass" : "fail";
      } else if (typeof v === "number" && Number.isFinite(v)) {
        const n = rhs as number;
        const ok = key === "lt" ? v < n : key === "lte" ? v <= n : key === "gt" ? v > n : v >= n;
        s = ok ? "pass" : "fail";
      }
    }
    out[name] = s;
  }
  return out;
}
