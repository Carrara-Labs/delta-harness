// Every example under examples/judge dry-runs clean: the policy parses, the rows resolve, no
// field warning, and where derive/checks are declared the CLI shows them per row.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseJudgeFile } from "../src/judge";
import { fsRecipeStore } from "../src/judge-recipes";

const ROOT = join(import.meta.dir, "..", "examples", "judge");

describe("examples/judge", () => {
  for (const name of readdirSync(ROOT)) {
    test(`${name} parses and dry-runs`, async () => {
      const file = parseJudgeFile(readFileSync(join(ROOT, name, "judge.json"), "utf8"));
      expect(file.policies.length).toBe(1);
      const p = Bun.spawn(
        ["bun", "src/index.ts", "judge", "test", join(ROOT, name, "fixture.json")],
        {
          cwd: join(import.meta.dir, ".."),
          env: { ...process.env, DELTA_JUDGE_KEY: "", DELTA_JUDGE_JSON_B64: "" },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
      expect(code).toBe(0);
      const o = JSON.parse(out);
      expect(o.warning).toBeUndefined();
      expect(o.rows.would_judge).toBeGreaterThan(0);
      const policy = file.policies[0];
      if (policy?.derive || policy?.checks) {
        expect(Array.isArray(o.checks)).toBe(true);
        expect(o.checks.length).toBeGreaterThan(0);
      }
      if (!Object.keys(policy?.questions ?? {}).length) {
        expect(o.requests).toBe(0);
        expect(o.outbound.reserve_usd).toBe(0);
      }
      // a shelf shipped with the example loads as promoted under its pin, for anyone
      if (file.tool?.recipes.default) {
        const store = fsRecipeStore(join(ROOT, name), file.tool.recipes, "someone-else", {
          model: "m",
          engine: "e",
        });
        expect(store.load(file.tool.recipes.default).status).toBe("promoted");
      }
    });
  }
});
