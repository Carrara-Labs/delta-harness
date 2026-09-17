import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** `delta judge test` runs the real resolver chain with no network: what the operator reads is
 * what the daemon would send, the key never appears, and nothing is charged. */
describe("delta judge test", () => {
  const dir = mkdtempSync(join(tmpdir(), "judge-cli-"));
  const judge = {
    version: 1,
    policies: {
      fits: {
        on: "tool.result",
        tool: "aperture__fiber_call",
        rows: ["output.data", "payload.output.data"],
        row_fields: ["name", "headline"],
        ask: { from: "run.input", after: 'Q: """', until: '"""', thread: 2 },
        questions: { fits: { instructions: "Does `row` fit `ask`?" } },
        mode: "shadow",
        threshold: { fits: 0.5 },
        batch: 2,
        max_rows: 3,
      },
    },
  };
  const fixture = {
    tool: "aperture__fiber_call",
    judge,
    input:
      'Q: """founders in London"""\nRouting: private token=sk-abcdefghijklmnopqrstuvwxyz0123456789',
    prior_inputs: ['Q: """founders in Europe"""\ntoken=x'],
    result: {
      payload: {
        output: {
          data: [
            { name: "A", headline: "founder @ x", email: "a@x" },
            { name: "B", headline: "cto" },
            { name: "C", headline: "ceo" },
            { name: "D", headline: "vp" },
          ],
        },
      },
    },
  };
  const path = join(dir, "fx.json");
  writeFileSync(path, JSON.stringify(fixture));

  async function run(env: Record<string, string>, args = [path]) {
    const p = Bun.spawn(["bun", "src/index.ts", "judge", "test", ...args], {
      env: { ...process.env, ...env, DELTA_JUDGE_JSON_B64: "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    return { out, err, code };
  }

  test("prints the ask with its thread, the resolved rows and the exact first request; the key never leaks", async () => {
    const r = await run({
      DELTA_JUDGE_KEY: "sk-abcdefghijklmnopqrstuvwxyz0123456789",
      DELTA_JUDGE_EGRESS: "1",
    });
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("sk-abcdefghijklmnopqrstuvwxyz0123456789");
    const o = JSON.parse(r.out);
    expect(o.egress).toBe("authorized");
    expect(o.key).toBe("set");
    expect(o.policy).toBe("fits");
    expect(o.ask).toContain("founders in Europe");
    expect(o.ask).toContain("Now the user asks: founders in London");
    expect(o.ask).not.toContain("token");
    expect(o.rows).toEqual({ resolved: 4, would_judge: 3, empty: 0, capped: 1, batch: 2 });
    expect(o.requests).toBe(2);
    expect(o.first_request.state.rows).toEqual([
      { name: "A", headline: "founder @ x" },
      { name: "B", headline: "cto" },
    ]);
    expect(Object.keys(o.first_request.questions)).toEqual(["fits__0", "fits__1"]);
    expect(o.first_request.questions.fits__1.instructions).toContain("`rows[1]`");
    expect(o.outbound.reserve_usd).toBeGreaterThan(0);
    expect(o.warning).toBeUndefined();
    const stale = join(dir, "stale.json");
    writeFileSync(
      stale,
      JSON.stringify({
        ...fixture,
        judge: {
          ...judge,
          policies: { fits: { ...judge.policies.fits, row_fields: ["name", "roles", "title"] } },
        },
      }),
    );
    const w = JSON.parse(
      (await run({ DELTA_JUDGE_KEY: "k", DELTA_JUDGE_EGRESS: "1" }, [stale])).out,
    );
    expect(w.fields_absent).toEqual(["roles", "title"]);
    expect(w.warning).toBeUndefined();
    const none = join(dir, "none.json");
    writeFileSync(
      none,
      JSON.stringify({
        ...fixture,
        judge: { ...judge, policies: { fits: { ...judge.policies.fits, row_fields: ["roles"] } } },
      }),
    );
    const n = JSON.parse(
      (await run({ DELTA_JUDGE_KEY: "k", DELTA_JUDGE_EGRESS: "1" }, [none])).out,
    );
    expect(n.warning).toContain("every row would abstain");
    const kinded = join(dir, "kind.json");
    writeFileSync(
      kinded,
      JSON.stringify({
        ...fixture,
        judge: {
          ...judge,
          policies: {
            fits: { ...judge.policies.fits, kind: { path: "payload._rows_kind", is: "person" } },
          },
        },
      }),
    );
    const k = JSON.parse(
      (await run({ DELTA_JUDGE_KEY: "k", DELTA_JUDGE_EGRESS: "1" }, [kinded])).out,
    );
    expect(k.rows).toContain("skipped: kind");
    expect(k.rows).toContain("declares null");
  });

  test("scrubs a padded key everywhere it could surface, including a literal ask and errors", async () => {
    const lit = join(dir, "lit.json");
    const k = "sk-abcdefghijklmnopqrstuvwxyz0123456789";
    writeFileSync(
      lit,
      JSON.stringify({
        ...fixture,
        tool: `read_${k}`,
        judge: {
          ...judge,
          policies: {
            fits: { ...judge.policies.fits, tool: `read_${k}`, ask: { literal: `find ${k} now` } },
          },
        },
      }),
    );
    const r = await run({ DELTA_JUDGE_KEY: `  ${k}\n`, DELTA_JUDGE_EGRESS: "1" }, [lit]);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain(k);
    expect(JSON.parse(r.out).key).toBe("set");
    const bad = await run({ DELTA_JUDGE_KEY: k }, [join(dir, `missing-${k}.json`)]);
    expect(bad.code).toBe(1);
    expect(bad.err).not.toContain(k);
  });

  test("runs without the daemon config and reports safe mode", async () => {
    const r0 = await run({
      MODEL_HEADERS: "{not json",
      DELTA_JUDGE_KEY: "x",
      DELTA_JUDGE_EGRESS: "1",
    });
    expect(r0.code).toBe(0);
    const s = await run({
      DELTA_SAFE_MODE: "1",
      DELTA_JUDGE_KEY: "sk-abcdefghijklmnopqrstuvwxyz0123456789",
      DELTA_JUDGE_EGRESS: "1",
    });
    const so = JSON.parse(s.out);
    expect(so.safe_mode).toContain("ON");
    expect(so.key).toContain("MISSING");
  });

  test("says when the lane would not exist and when nothing matches", async () => {
    const r = await run({ DELTA_JUDGE_KEY: "   ", DELTA_JUDGE_EGRESS: "" });
    const o = JSON.parse(r.out);
    expect(o.key).toContain("MISSING");
    expect(o.egress).toContain("OFF");
    const other = join(dir, "other.json");
    writeFileSync(other, JSON.stringify({ ...fixture, tool: "read_file" }));
    const r2 = await run({}, [other]);
    expect(JSON.parse(r2.out).policy).toContain("none for tool");
    const bad = await run({}, [join(dir, "missing.json")]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("cannot read");
  });
});
