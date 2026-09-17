import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  admit,
  canonical,
  fsRecipeStore,
  normalize,
  parseRecipeFile,
  type RecipeDefinition,
  recipeHash,
} from "../src/judge-recipes";

const DEF: RecipeDefinition = {
  judge_fields: ["roles", "education"],
  questions: { is_sdr: { instructions: "Does `row.roles` show an SDR role?" } },
  threshold: 0.5,
  return: "matches",
};
const rails = (
  over: Partial<{ drafts: "own" | "all" | "none"; promoted: Record<string, string> }> = {},
) => ({
  drafts: "own" as const,
  promoted: {},
  ...over,
});

describe("recipe hashing", () => {
  test("canonical form sorts keys recursively, keeps array order, drops undefined; defaults do not change the hash", () => {
    expect(canonical({ b: 1, a: { d: [2, 1], c: undefined } })).toBe('{"a":{"d":[2,1]},"b":1}');
    const a = recipeHash(DEF);
    const b = recipeHash({
      ...DEF,
      questions: { is_sdr: { instructions: DEF.questions.is_sdr?.instructions ?? "" } },
    });
    expect(a).toBe(b);
    expect(recipeHash({ ...DEF, threshold: 0.6 })).not.toBe(a);
    expect(recipeHash({ ...DEF, judge_fields: ["education", "roles"] })).not.toBe(a); // order is meaning
    expect(normalize(DEF)).toEqual(DEF);
  });
});

describe("the fs store", () => {
  const ws = () => mkdtempSync(join(tmpdir(), "recipes-"));

  test("save writes a draft with engine-stamped provenance; load recomputes the hash; another run's draft is refused under `own`", () => {
    const w = ws();
    const mine = fsRecipeStore(w, rails(), "run-1", {
      model: "jev-1.13.0",
      engine: "0.2.18",
      now: () => new Date(0),
    });
    const { hash } = mine.save("sdr-screen", "current SDRs", DEF, false);
    const file = JSON.parse(readFileSync(join(w, "skills/judge/sdr-screen.json"), "utf8"));
    expect(file.provenance).toEqual({
      author_run: "run-1",
      created: "1970-01-01T00:00:00.000Z",
      model: "jev-1.13.0",
      engine: "0.2.18",
    });
    expect(file.hash).toBeUndefined(); // never stored: always recomputed
    const l = mine.load("sdr-screen");
    expect(l.hash).toBe(hash);
    expect(l.status).toBe("draft");
    expect(l.definition).toEqual(DEF);
    const other = fsRecipeStore(w, rails(), "run-2", { model: "m", engine: "e" });
    expect(() => other.load("sdr-screen")).toThrow("another run's draft");
    expect(
      fsRecipeStore(w, rails({ drafts: "all" }), "run-2", { model: "m", engine: "e" }).load(
        "sdr-screen",
      ).status,
    ).toBe("draft");
    expect(() =>
      fsRecipeStore(w, rails({ drafts: "none" }), "run-1", { model: "m", engine: "e" }).load(
        "sdr-screen",
      ),
    ).toThrow("allows no drafts");
    expect(() => mine.load("nope")).toThrow("no recipe named");
  });

  test("promotion pins a hash: it loads for anyone, a drifted file fails closed, and the name is reserved from saves", () => {
    const w = ws();
    const author = fsRecipeStore(w, rails(), "run-1", { model: "m", engine: "e" });
    const { hash } = author.save("fits", "generic fit", DEF, false);
    const promoted = rails({ promoted: { fits: hash } });
    const other = fsRecipeStore(w, promoted, "run-9", { model: "m", engine: "e" });
    expect(other.load("fits").status).toBe("promoted");
    expect(() => other.save("fits", "x", DEF, true)).toThrow("promoted recipe");
    // the file drifts (hand edit): nobody may load it, not even as a draft
    const p = join(w, "skills/judge/fits.json");
    const f = JSON.parse(readFileSync(p, "utf8"));
    f.definition.threshold = 0.1;
    writeFileSync(p, JSON.stringify(f));
    expect(() => other.load("fits")).toThrow("does not match its promoted hash");
    // the author's own store carries no pin, so for it the file is just its draft again
    expect(author.load("fits").status).toBe("draft");
    expect(other.list()).toEqual([
      { name: "fits", purpose: "generic fit", status: "draft", usable: false, own: false },
    ]);
  });

  test("an existing name needs revise and the same author; a revision changes the hash; a malformed file is off the shelf", () => {
    const w = ws();
    const mine = fsRecipeStore(w, rails(), "run-1", { model: "m", engine: "e" });
    const first = mine.save("aa", "one", DEF, false).hash;
    expect(() => mine.save("aa", "one", DEF, false)).toThrow("exists; pass save.revise");
    const second = mine.save("aa", "one revised", { ...DEF, threshold: 0.7 }, true).hash;
    expect(second).not.toBe(first);
    expect(mine.load("aa").purpose).toBe("one revised");
    const other = fsRecipeStore(w, rails({ drafts: "all" }), "run-2", { model: "m", engine: "e" });
    expect(() => other.save("aa", "steal", DEF, true)).toThrow("belongs to another run");
    expect(() => mine.save("Bad Name", "x", DEF, false)).toThrow("recipe name must match");
    expect(() => mine.save("bb", "", DEF, false)).toThrow("save.purpose");
    writeFileSync(join(w, "skills/judge/broken.json"), "{not json");
    writeFileSync(
      join(w, "skills/judge/renamed.json"),
      JSON.stringify({
        ...JSON.parse(readFileSync(join(w, "skills/judge/aa.json"), "utf8")),
        name: "aa",
      }),
    );
    expect(mine.list().map((r) => r.name)).toEqual(["aa"]);
    expect(() => parseRecipeFile("{}", "x")).toThrow("schema_version");
    // an extra definition key can never ride into the tool's arguments unhashed
    const smug = JSON.parse(readFileSync(join(w, "skills/judge/aa.json"), "utf8"));
    smug.definition.source = { call_id: "x" };
    writeFileSync(join(w, "skills/judge/smug.json"), JSON.stringify({ ...smug, name: "smug" }));
    expect(() => mine.load("smug")).toThrow('unknown key "source"');
    expect(mine.list().map((r) => r.name)).toEqual(["aa"]);
  });

  test("a symlinked shelf is refused whole; a failed save leaves no placeholder", () => {
    const w = ws();
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    mkdirSync(join(w, "skills"));
    symlinkSync(outside, join(w, "skills/judge"));
    const s = fsRecipeStore(w, rails(), "run-1", { model: "m", engine: "e" });
    expect(() => s.save("esc", "x", DEF, false)).toThrow("is a symlink");
    expect(() => s.load("esc")).toThrow("is a symlink");
    expect(() => s.list()).toThrow("is a symlink");
    expect(readdirSync(outside)).toEqual([]);
    // a symlinked `skills` and a symlinked recipe file are refused the same way, on every path
    const w3 = ws();
    symlinkSync(outside, join(w3, "skills"));
    const s3 = fsRecipeStore(w3, rails(), "run-1", { model: "m", engine: "e" });
    expect(() => s3.save("esc", "x", DEF, false)).toThrow("is a symlink");
    expect(() => s3.load("esc")).toThrow("is a symlink");
    expect(() => s3.list()).toThrow("is a symlink");
    const w4 = ws();
    const s4 = fsRecipeStore(w4, rails(), "run-1", { model: "m", engine: "e" });
    s4.save("real", "x", DEF, false);
    symlinkSync(join(outside, "elsewhere.json"), join(w4, "skills/judge/link.json"));
    expect(() => s4.load("link")).toThrow("is a symlink");
    expect(() => s4.save("link", "x", DEF, false)).toThrow("is a symlink");
    expect(() => s4.list()).toThrow("is a symlink");
    expect(readdirSync(outside)).toEqual([]);
    const w2 = ws();
    const s2 = fsRecipeStore(w2, rails(), "run-1", { model: "m", engine: "e" });
    s2.save("ok", "x", DEF, false);
    expect(readdirSync(join(w2, "skills/judge"))).toEqual(["ok.json"]); // no temp, no placeholder
  });

  test("admit is pure and exhaustive", () => {
    const file = {
      schema_version: 1 as const,
      name: "n",
      purpose: "p",
      definition: DEF,
      provenance: { author_run: "r1", created: "", model: "", engine: "" },
    };
    const h = recipeHash(DEF);
    expect(admit(file, h, rails({ promoted: { n: h } }), "zzz")).toEqual({
      status: "promoted",
      usable: true,
    });
    expect(admit(file, h, rails({ promoted: { n: "0".repeat(64) } }), "r1").usable).toBe(false);
    expect(admit(file, h, rails(), "r1").usable).toBe(true);
    expect(admit(file, h, rails(), "r2").usable).toBe(false);
    expect(admit(file, h, rails({ drafts: "all" }), "r2").usable).toBe(true);
    expect(admit(file, h, rails({ drafts: "none" }), "r1").usable).toBe(false);
  });
});
