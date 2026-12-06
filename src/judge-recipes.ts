// The judge recipe shelf (slice 2, part 2): a saved question set the agent designed, kept as
// one JSON file per name under `<workspace>/skills/judge/`, written ONLY by the engine's save
// path, loadable by a later run under the operator's rails. Trust is loader admission: a
// PROMOTED recipe (the operator pinned its hash in judge.json) loads for any run; a DRAFT loads
// for its author run (`drafts: own`), for every run (`all`) or for none. The hash is recomputed
// from the normalized definition on every load; the file's own claims are never trusted.
import { createHash } from "node:crypto";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { JudgeQuestion, JudgeToolRails } from "./judge";
import { type Checks, type Derive, parseChecks, parseDerive } from "./judge-checks";

export const RECIPE_DIR = "skills/judge";
export const RECIPE_NAME = /^[a-z0-9][a-z0-9-]{1,48}$/;
export const RECIPE_PURPOSE_MAX = 200;
export const RECIPE_FILE_MAX = 32_000;
export const RECIPE_LIST_MAX = 50;

/** What a recipe pins: exactly the judgment, nothing about the source or the ask. */
export type RecipeDefinition = {
  derive?: Derive;
  checks?: Checks;
  /** Below this a score is a decided no (default = threshold). */
  reject?: number;
  judge_fields: string[];
  return_fields?: string[];
  questions: Record<string, JudgeQuestion>;
  combine?: { all?: string[]; any?: string[] };
  threshold: number;
  return: "matches" | "scores" | "counts";
};

export const DEFINITION_KEYS: ReadonlySet<string> = new Set([
  "judge_fields",
  "return_fields",
  "questions",
  "derive",
  "checks",
  "reject",
  "combine",
  "threshold",
  "return",
]);

export type RecipeFile = {
  schema_version: 1;
  name: string;
  purpose: string;
  definition: RecipeDefinition;
  /** Engine-stamped: never taken from a caller. */
  provenance: { author_run: string; created: string; model: string; engine: string };
};

export type RecipeStatus = "promoted" | "draft";

export type LoadedRecipe = {
  name: string;
  purpose: string;
  definition: RecipeDefinition;
  hash: string;
  status: RecipeStatus;
  author_run: string;
};

export type RecipeListing = {
  name: string;
  purpose: string;
  status: RecipeStatus;
  usable: boolean;
  own: boolean;
};

/** The store the tool talks to; the fs-backed one below, a fake in tests. */
export type RecipeStore = {
  runId: string;
  /** Throws with an agent-readable reason when the recipe is missing, malformed or not
   * admitted for this run (a promoted name whose file drifted fails CLOSED). */
  load(name: string): LoadedRecipe;
  /** Throws when the name is reserved (promoted, or another run's file), exists without
   * `revise`, or the file cannot be written atomically. */
  save(name: string, purpose: string, def: RecipeDefinition, revise: boolean): { hash: string };
  list(): RecipeListing[];
};

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Canonical JSON: keys sorted recursively, arrays kept in order, defaults materialized by the
 * caller. Two definitions that judge identically hash identically. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (isObj(v))
    return `{${Object.keys(v)
      .sort()
      .filter((k) => v[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(",")}}`;
  return JSON.stringify(v);
}

export function recipeHash(def: RecipeDefinition): string {
  return createHash("sha256")
    .update(canonical(normalize(def)), "utf8")
    .digest("hex");
}

/** The definition with its defaults written out, so a hash never depends on what was omitted. */
export function normalize(def: RecipeDefinition): RecipeDefinition {
  const out: RecipeDefinition = {
    judge_fields: [...def.judge_fields],
    questions: Object.fromEntries(
      Object.entries(def.questions).map(([k, q]) => [
        k,
        {
          instructions: q.instructions,
          ...(q.criteria ? { criteria: { ...q.criteria } } : {}),
        },
      ]),
    ),
    threshold: def.threshold,
    return: def.return,
  };
  if (def.return_fields) out.return_fields = [...def.return_fields];
  if (def.combine) out.combine = { ...def.combine };
  if (def.derive) out.derive = structuredClone(def.derive);
  if (def.checks) out.checks = structuredClone(def.checks);
  if (def.reject !== undefined) out.reject = def.reject;
  return out;
}

/** Structural parse of a recipe file. Semantic validation (fields against the rails, question
 * text, thresholds) happens at USE time through the tool's own argument parser, so a recipe
 * never grants anything the rails would refuse today. */
export function parseRecipeFile(raw: string, expectName: string): RecipeFile {
  const fail = (m: string) => new Error(`recipe "${expectName}": ${m}`);
  if (raw.length > RECIPE_FILE_MAX) throw fail("file too large");
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw fail("not JSON");
  }
  if (!isObj(v) || v.schema_version !== 1) throw fail("schema_version must be 1");
  if (v.name !== expectName) throw fail("name does not match the file name");
  if (typeof v.purpose !== "string" || !v.purpose.trim() || v.purpose.length > RECIPE_PURPOSE_MAX)
    throw fail("purpose must be a short string");
  const d = v.definition;
  if (!isObj(d)) throw fail("definition missing");
  // Only the hashed keys may exist: an extra key would ride into the tool's arguments
  // unhashed (a `source` or an `ask` smuggled in a file).
  for (const k of Object.keys(d))
    if (!DEFINITION_KEYS.has(k)) throw fail(`definition: unknown key "${k}"`);
  const strs = (x: unknown) => Array.isArray(x) && x.every((s) => typeof s === "string");
  if (!strs(d.judge_fields) || !(d.judge_fields as string[]).length)
    throw fail("definition.judge_fields must be a non-empty string array");
  if (d.return_fields !== undefined && !strs(d.return_fields))
    throw fail("definition.return_fields must be a string array");
  if (d.derive !== undefined) parseDerive(d.derive, fail);
  if (d.checks !== undefined) parseChecks(d.checks, fail);
  if (!isObj(d.questions) || (!Object.keys(d.questions).length && d.checks === undefined))
    throw fail("definition.questions missing");
  for (const [k, q] of Object.entries(d.questions)) {
    if (!isObj(q) || typeof q.instructions !== "string") throw fail(`question "${k}" malformed`);
    if (q.criteria !== undefined && !isObj(q.criteria))
      throw fail(`question "${k}" criteria malformed`);
  }
  if (d.combine !== undefined && !isObj(d.combine)) throw fail("definition.combine malformed");
  if (typeof d.threshold !== "number" || !(d.threshold > 0 && d.threshold < 1))
    throw fail("definition.threshold must be in (0,1)");
  if (
    d.reject !== undefined &&
    (typeof d.reject !== "number" || !(d.reject > 0 && d.reject <= d.threshold))
  )
    throw fail("definition.reject must be in (0, threshold]");
  if (d.return !== "matches" && d.return !== "scores" && d.return !== "counts")
    throw fail("definition.return malformed");
  const p = v.provenance;
  if (!isObj(p) || typeof p.author_run !== "string" || typeof p.created !== "string")
    throw fail("provenance missing");
  return {
    schema_version: 1,
    name: expectName,
    purpose: v.purpose,
    definition: d as unknown as RecipeDefinition,
    provenance: {
      author_run: p.author_run,
      created: p.created,
      model: typeof p.model === "string" ? p.model : "",
      engine: typeof p.engine === "string" ? p.engine : "",
    },
  };
}

export type RecipeRails = JudgeToolRails["recipes"];

/** Admission for one run: promoted means the file hash equals the pinned one (a drifted file
 * fails closed, never falls back to draft access); a draft is admitted by the operator's
 * `drafts` policy and authorship. */
export function admit(
  file: RecipeFile,
  hash: string,
  rails: RecipeRails,
  runId: string,
): { status: RecipeStatus; usable: boolean; reason?: string } {
  const pinned = rails.promoted[file.name];
  if (pinned !== undefined) {
    if (pinned === hash) return { status: "promoted", usable: true };
    return {
      status: "draft",
      usable: false,
      reason: `promoted recipe "${file.name}" does not match its promoted hash; refusing (operator: re-promote or restore the file)`,
    };
  }
  const own = file.provenance.author_run === runId;
  if (rails.drafts === "all" || (rails.drafts === "own" && own))
    return { status: "draft", usable: true };
  return {
    status: "draft",
    usable: false,
    reason:
      rails.drafts === "none"
        ? `recipe "${file.name}" is a draft and the operator allows no drafts`
        : `recipe "${file.name}" is another run's draft; save your own under a new name`,
  };
}

/** The fs-backed store rooted at `<workspace>/skills/judge`. */
export function fsRecipeStore(
  workspace: string,
  rails: RecipeRails,
  runId: string,
  stamp: { model: string; engine: string; now?: () => Date },
): RecipeStore {
  const dir = resolve(workspace, RECIPE_DIR);
  // The shelf is a real directory inside the workspace: a symlinked `skills` or `skills/judge`
  // (or a symlinked file) would let a save land outside the guard, so it is refused whole.
  const noLink = (p: string) => {
    let st: ReturnType<typeof lstatSync> | undefined;
    try {
      st = lstatSync(p);
    } catch {
      return; // absent is fine: created on first save
    }
    if (st.isSymbolicLink()) throw new Error(`recipe shelf: ${p} is a symlink; refusing`);
  };
  const assertShelf = () => {
    noLink(resolve(workspace, "skills"));
    noLink(dir);
  };
  const pathOf = (name: string) => {
    if (!RECIPE_NAME.test(name)) throw new Error(`recipe name must match ${RECIPE_NAME.source}`);
    assertShelf();
    const p = join(dir, `${name}.json`);
    noLink(p);
    return p;
  };
  const read = (name: string): { file: RecipeFile; hash: string } | null => {
    const p = pathOf(name);
    let raw: string;
    try {
      if (!statSync(p).isFile()) return null;
      raw = readFileSync(p, "utf8");
    } catch {
      return null;
    }
    const file = parseRecipeFile(raw, name);
    return { file, hash: recipeHash(file.definition) };
  };
  return {
    runId,
    load(name) {
      const got = read(name);
      if (!got) throw new Error(`no recipe named "${name}" (use {list: true} to see the shelf)`);
      const a = admit(got.file, got.hash, rails, runId);
      if (!a.usable) throw new Error(a.reason ?? "not admitted");
      return {
        name,
        purpose: got.file.purpose,
        definition: got.file.definition,
        hash: got.hash,
        status: a.status,
        author_run: got.file.provenance.author_run,
      };
    },
    save(name, purpose, def, revise) {
      const p = pathOf(name);
      if (typeof purpose !== "string" || !purpose.trim() || purpose.length > RECIPE_PURPOSE_MAX)
        throw new Error(
          `save.purpose must be a non-empty string of at most ${RECIPE_PURPOSE_MAX} chars`,
        );
      if (rails.promoted[name] !== undefined)
        throw new Error(`"${name}" is a promoted recipe; save your variant under a new name`);
      const existing = read(name);
      if (existing) {
        if (!revise)
          throw new Error(
            `recipe "${name}" exists; pass save.revise: true to replace your own draft, or use a new name`,
          );
        if (existing.file.provenance.author_run !== runId)
          throw new Error(`recipe "${name}" belongs to another run; save under a new name`);
      }
      const norm = normalize(def);
      const file: RecipeFile = {
        schema_version: 1,
        name,
        purpose: purpose.trim(),
        definition: norm,
        provenance: {
          author_run: runId,
          created: (stamp.now?.() ?? new Date()).toISOString(),
          model: stamp.model,
          engine: stamp.engine,
        },
      };
      const body = JSON.stringify(file, null, 2);
      if (body.length > RECIPE_FILE_MAX) throw new Error("recipe too large to save");
      mkdirSync(dir, { recursive: true });
      assertShelf();
      // Publication is atomic and never leaves a placeholder: the body is written to a temp
      // file, then a fresh name is LINKED into place (fails if the name appeared meanwhile,
      // nothing half-written is ever visible) and a revision is renamed over the old file.
      // Saves are synchronous, so within the daemon they cannot interleave; one daemon owns a
      // workspace, so no second writer exists by deployment.
      const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
      try {
        writeFileSync(tmp, body, { flag: "wx" });
        if (existing) renameSync(tmp, p);
        else {
          try {
            linkSync(tmp, p);
          } catch {
            throw new Error(`recipe "${name}" was created concurrently; use a new name`);
          }
        }
      } finally {
        try {
          unlinkSync(tmp);
        } catch {
          // already renamed away
        }
      }
      return { hash: recipeHash(norm) };
    },
    list() {
      assertShelf();
      let names: string[];
      try {
        names = readdirSync(dir)
          .filter((f) => f.endsWith(".json"))
          .map((f) => f.slice(0, -5))
          .filter((n) => RECIPE_NAME.test(n))
          .sort();
      } catch {
        return [];
      }
      const out: RecipeListing[] = [];
      for (const name of names.slice(0, RECIPE_LIST_MAX)) {
        let got: { file: RecipeFile; hash: string } | null;
        try {
          got = read(name);
        } catch (e) {
          if (e instanceof Error && e.message.includes("is a symlink")) throw e; // refused whole
          continue; // a malformed file is not on the shelf
        }
        if (!got) continue;
        const a = admit(got.file, got.hash, rails, runId);
        out.push({
          name,
          purpose: got.file.purpose,
          status: a.status,
          usable: a.usable,
          own: got.file.provenance.author_run === runId,
        });
      }
      return out;
    },
  };
}
