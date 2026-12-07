// `delta judge replay`: stored tool results scored by the daemon's own lane, one JSON line each.
// It is how a reader checks the judge against pages it already holds, with no lane and no agent.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cliJudgeReplay } from "../src/cli";
import { JudgeLane, parseJudgeFile } from "../src/judge";
import type { JudgeClient } from "../src/judge-providers";
import { fakeProvider } from "./_judge-fakes";

const POLICY = JSON.stringify({
  version: 1,
  policies: {
    people: {
      on: "tool.result",
      tool: "search",
      when: { arg: "endpoint", matches: ["/people"] },
      rows: "output.data",
      row_fields: ["headline", "location"],
      redact_names: ["name"],
      ask: { from: "run.input", after: 'Q: """', until: '"""' },
      questions: { fits: { instructions: "Does `row` fit `ask`?" } },
      threshold: { fits: 0.5 },
      reject: { fits: 0.35 },
      mode: "filter",
    },
  },
});

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function fixture(body: Record<string, unknown>): string {
  const d = mkdtempSync(join(tmpdir(), "judge-replay-"));
  dirs.push(d);
  const p = join(d, "page.json");
  writeFileSync(p, JSON.stringify(body));
  return p;
}

// Scores by row order: the second row is a clear no.
const sent: unknown[] = [];
const client: JudgeClient = async (batch) => {
  sent.push(batch);
  const scores: Record<string, number> = {};
  (batch.rows as unknown[]).forEach((_, j) => {
    scores[`fits__${j}`] = j === 1 ? 0.1 : 0.9;
  });
  return { ok: true, scores, inputTokens: 100, costUsd: 0, model: "m", latencyMs: 1 };
};
const lane = () =>
  new JudgeLane({ policies: parseJudgeFile(POLICY).policies, provider: fakeProvider(client) });

const page = {
  tool: "search",
  args: { endpoint: "/people" },
  input: 'Q: """sales people in Paris, reach me at a.b@example.com"""',
  result: {
    output: {
      data: [
        {
          name: "Ada Lovelace-King",
          headline: "Ada Lovelace-King | Account executive",
          location: "Paris",
        },
        { name: "B. Example", headline: "Chef", location: "Lyon" },
        { name: "C. Example", headline: "Sales manager", location: "Paris" },
      ],
    },
  },
};

describe("judge replay", () => {
  test("scores by row index, and the rows a filter at the reject cut would remove", async () => {
    sent.length = 0;
    const lines: string[] = [];
    const code = await cliJudgeReplay([fixture(page)], lane(), (l) => lines.push(l));
    expect(code).toBe(0);
    const r = JSON.parse(lines[0] ?? "{}");
    expect(r).toMatchObject({ policy: "people", rows_in: 3, rows_judged: 3, reject: 0.35 });
    expect(r.removed).toEqual([1]);
    expect(r.scores.map(([i]: [number, number]) => i)).toEqual([0, 1, 2]);
    // What left for the classifier: the allowed fields only, and no contact detail from the ask.
    const out = JSON.stringify(sent);
    expect(out).not.toContain("Example"); // names are not in row_fields
    // And a name written inside an allowed field is removed by the row's own name tokens.
    expect(out).not.toMatch(/Ada|Lovelace|King/);
    expect(out).toContain("[name] | Account executive");
    expect(out).not.toContain("a.b@example.com");
    expect(out).toContain("[email]");
  });

  test("a page the policy does not cover is skipped, not judged", async () => {
    sent.length = 0;
    const lines: string[] = [];
    const other = fixture({ ...page, args: { endpoint: "/companies" } });
    expect(await cliJudgeReplay([other], lane(), (l) => lines.push(l))).toBe(0);
    expect(JSON.parse(lines[0] ?? "{}").skipped).toContain("no policy");
    expect(sent).toHaveLength(0);
  });

  test("a failed request is counted by class, status and the endpoint's code; its rows abstain and nothing else is said", async () => {
    const failing: JudgeClient = async () => ({
      ok: false,
      error: "rate limited: slow down, key sk-should-never-print",
      class: "request",
      status: 400,
      code: "invalid_state",
      latencyMs: 1,
    });
    const l = new JudgeLane({
      policies: parseJudgeFile(POLICY).policies,
      provider: fakeProvider(failing),
    });
    const lines: string[] = [];
    expect(await cliJudgeReplay([fixture(page)], l, (x) => lines.push(x))).toBe(0);
    const r = JSON.parse(lines[0] ?? "{}");
    expect(r.failures).toEqual({ "request:400:invalid_state": 1 });
    expect(r.rows_abstained).toBe(3);
    expect(lines[0]).not.toContain("slow down"); // counts only, never the endpoint's text
  });

  test("a result line of exactly 4,096 characters keeps its newline (console.log on Bun 1.3.13 drops it)", () => {
    // In a child, so the bytes are read off a real pipe the way a reader takes them.
    const cli = join(import.meta.dir, "..", "src", "cli.ts");
    const code = `import { stdoutLine } from ${JSON.stringify(cli)};
      for (const n of [4095, 4096, 4097, 8192]) {
        stdoutLine(JSON.stringify({ n, pad: "x".repeat(n - JSON.stringify({ n, pad: "" }).length) }));
        stdoutLine(JSON.stringify({ after: n }));
      }`;
    const r = Bun.spawnSync(["bun", "-e", code]);
    expect(r.exitCode).toBe(0);
    const lines = r.stdout.toString().split("\n").filter(Boolean);
    expect(lines).toHaveLength(8);
    expect(lines.map((l) => l.length).filter((_, i) => i % 2 === 0)).toEqual([
      4095, 4096, 4097, 8192,
    ]);
    for (const l of lines) expect(() => JSON.parse(l)).not.toThrow();
  });

  test("without a lane it says what is missing", async () => {
    expect(await cliJudgeReplay(["x.json"], undefined, () => {})).toBe(1);
  });
});
