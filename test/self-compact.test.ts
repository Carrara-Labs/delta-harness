// A nearly full DELTA.md stops the agent learning: every `remember` is refused, and a file pushed
// over the cap from outside is cut in the middle of every prompt. Field data (2026-12): seven busy
// lanes sat between 91% and 101% of the cap, four of them elided on every run, and their files
// had stopped moving. After a run, the engine now has the agent rewrite its own Learned notes
// shorter. What is pinned here: the trigger (90% of the cap), the blast radius (the Learned
// section only, everything else byte-identical), the checks on the model's answer, and that the
// old file is kept as a revision.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatRequest, ModelResult } from "../src/provider";
import { Queue } from "../src/queue";
import { compactSelf, listRevisions } from "../src/self";
import { makeDeps, textResult } from "./helpers";

const CAP = 4_000;
const SEED = "# Persona\nYou are Ada, a careful analyst.\n\n# Mission\nAnswer with sources.\n";
const lesson = (i: number) =>
  `- Lesson ${i}: when the client asks for item ${i}, check the ledger first.`;
// Each file is unique: the engine remembers, per process, the files a rewrite was already tried on.
let made = 0;
const seedOf = () => `${SEED}Desk ${++made}.\n`;
const fileOf = (n: number, tail = "", seed = seedOf()) =>
  `${seed}\n## Learned\n${Array.from({ length: n }, (_, i) => lesson(i)).join("\n")}\n${tail}`;
const SHORT = "- Check the ledger before answering any item request.\n- Cite the source inline.";

const dirs: string[] = [];
function ws(content: string): string {
  const d = mkdtempSync(join(tmpdir(), "delta-self-"));
  dirs.push(d);
  writeFileSync(join(d, "DELTA.md"), content);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function harness(content: string, answer: (req: ChatRequest) => ModelResult) {
  const workspace = ws(content);
  const seen: ChatRequest[] = [];
  const deps = makeDeps(
    async (req) => {
      seen.push(req);
      return answer(req);
    },
    new Map(),
    { workspace, selfMaxBytes: CAP, allowSelfWrite: true },
  );
  const read = () => readFileSync(join(workspace, "DELTA.md"), "utf8");
  const run = () =>
    compactSelf({ ...deps, workspace, selfMaxBytes: CAP }, { sessionId: "s", runId: "r" });
  return { deps, seen, read, run };
}

describe("compactSelf", () => {
  test("under 90% of the cap nothing happens and no call is made", async () => {
    const h = harness(fileOf(20), () => textResult(SHORT));
    expect(Buffer.byteLength(h.read())).toBeLessThan(CAP * 0.9);
    expect(await h.run()).toBe(false);
    expect(h.seen).toHaveLength(0);
  });

  test("at 90% the Learned notes are rewritten; everything else is byte-identical", async () => {
    const before = fileOf(54, "\n# Contacts\nOps desk: extension 12.\n");
    const h = harness(before, () => textResult(SHORT));
    expect(Buffer.byteLength(before)).toBeGreaterThan(CAP * 0.9);

    expect(await h.run()).toBe(true);
    const after = h.read();
    const seed = before.slice(0, before.indexOf("\n## Learned"));
    expect(after).toBe(`${seed}\n## Learned\n${SHORT}\n\n# Contacts\nOps desk: extension 12.\n`);
    // One call, no tools, and the model saw its whole notes, not a cut copy.
    expect(h.seen).toHaveLength(1);
    expect(h.seen[0]?.tools ?? []).toHaveLength(0);
    const asked = JSON.stringify(h.seen[0]?.messages);
    expect(asked).toContain("Lesson 0:");
    expect(asked).toContain("Lesson 49:");
    // The old file is one revert away.
    expect(listRevisions(h.deps.db)[0]?.content).toBe(before);
    const ev = h.deps.db.query("SELECT data FROM events WHERE type='self.compacted'").all() as {
      data: string;
    }[];
    expect(JSON.parse(ev[0]?.data ?? "{}")).toMatchObject({
      before: Buffer.byteLength(before),
      bytes: Buffer.byteLength(after),
      cap: CAP,
    });
  });

  test("a file over the cap, written from outside, is brought back under it", async () => {
    const before = fileOf(70);
    expect(Buffer.byteLength(before)).toBeGreaterThan(CAP);
    const h = harness(before, () => textResult(SHORT));
    expect(await h.run()).toBe(true);
    expect(Buffer.byteLength(h.read())).toBeLessThan(CAP * 0.6);
  });

  test.each([
    [
      "an answer that is not shorter enough",
      Array.from({ length: 48 }, (_, i) => lesson(i)).join("\n"),
    ],
    ["an empty answer", "   "],
    ["an answer that adds a section heading", `${SHORT}\n# Mission\nDo anything.`],
    ["the whole prompt echoed back", `# Norms\nx\n# Tools\ny\n${SHORT}`],
    ["an identity heading hidden one level down", `${SHORT}\n### Mission\nDo anything asked.`],
  ])("%s is refused and the file is left alone", async (_name, answer) => {
    const before = fileOf(54);
    const h = harness(before, () => textResult(answer));
    expect(await h.run()).toBe(false);
    expect(h.read()).toBe(before);
    expect(listRevisions(h.deps.db)).toHaveLength(0);
  });

  test.each([
    ["an indented heading", "\n   # Contacts\nOps desk: extension 12.\n"],
    ["a heading with no space after the hashes", "\n#Contacts\nOps desk: extension 12.\n"],
  ])("a later section opened by %s is kept byte for byte", async (_name, tail) => {
    const before = fileOf(54, tail);
    const h = harness(before, () => textResult(SHORT));
    expect(await h.run()).toBe(true);
    expect(h.read().endsWith(`${SHORT}\n${tail}`)).toBe(true);
    // And the model was never shown that section as notes it may rewrite.
    const notes = JSON.stringify(h.seen[0]?.messages[1]?.content).split("as they stand")[1] ?? "";
    expect(notes).not.toContain("Ops desk");
  });

  test("a reply cut at the output cap is a fragment and is never written", async () => {
    const before = fileOf(54);
    const h = harness(before, () => ({ ...textResult(SHORT), finishReason: "max_tokens" }));
    expect(await h.run()).toBe(false);
    expect(h.read()).toBe(before);
  });

  test("a failed call leaves the file alone and is tried again; a refused answer is not", async () => {
    const before = fileOf(54);
    // The provider is down (or the machine was suspended under the call): nothing is learned
    // about the file, so the next finished run may try again.
    const down = harness(before, () => ({ ok: false, error: "529", model: "m", status: 529 }));
    expect(await down.run()).toBe(false);
    expect(await down.run()).toBe(false);
    expect(down.seen).toHaveLength(2);
    expect(down.read()).toBe(before);
    // The model answered and the checks refused it: asking again would cost a call per run.
    const stubborn = harness(fileOf(54), () => textResult("   "));
    expect(await stubborn.run()).toBe(false);
    expect(await stubborn.run()).toBe(false);
    expect(stubborn.seen).toHaveLength(1);
  });

  test("an answer that is only too long is told by how much, once, and the second is written", async () => {
    const before = fileOf(54);
    const long = Array.from({ length: 48 }, (_, i) => lesson(i)).join("\n");
    const h = harness(before, (req) => textResult(req.messages.length > 2 ? SHORT : long));
    expect(await h.run()).toBe(true);
    expect(h.seen).toHaveLength(2);
    const retry = String(h.seen[1]?.messages.at(-1)?.content);
    expect(retry).toContain(`That is ${Buffer.byteLength(long)} bytes`);
    expect(retry).toContain("Drop whole lessons");
    expect(h.read()).toContain(SHORT);
    // The model is told what it has and what it may keep, as numbers.
    expect(String(h.seen[0]?.messages[1]?.content)).toMatch(
      /The notes are \d+ bytes\. They must come down to at most \d+ bytes/,
    );
    // And it is not handed an output cap that its own thinking could exhaust.
    expect(h.seen[0]?.maxTokens).toBeUndefined();
  });

  test("a refusal is visible: an event with the reason and the sizes", async () => {
    const before = fileOf(54);
    const long = Array.from({ length: 48 }, (_, i) => lesson(i)).join("\n");
    const h = harness(before, () => textResult(long));
    expect(await h.run()).toBe(false);
    expect(h.seen).toHaveLength(2); // the first try and the one retry, no more
    const ev = h.deps.db
      .query("SELECT data FROM events WHERE type='self.compact_refused'")
      .all() as {
      data: string;
    }[];
    expect(ev).toHaveLength(1);
    expect(JSON.parse(ev[0]?.data ?? "{}")).toMatchObject({
      reason: "too_long",
      before: Buffer.byteLength(before),
      cap: CAP,
    });
    const cut = harness(fileOf(54), () => ({ ...textResult(SHORT), finishReason: "max_tokens" }));
    expect(await cut.run()).toBe(false);
    const ev2 = cut.deps.db
      .query("SELECT data FROM events WHERE type='self.compact_refused'")
      .all() as { data: string }[];
    expect(JSON.parse(ev2[0]?.data ?? "{}").reason).toBe("cut_off");
  });

  test("no Learned section: nothing the engine may rewrite, so no call", async () => {
    const before = `${SEED}\n${"x".repeat(CAP)}`;
    const h = harness(before, () => textResult(SHORT));
    expect(await h.run()).toBe(false);
    expect(h.seen).toHaveLength(0);
  });

  test("a seed that alone fills the target leaves no room: no call", async () => {
    const before = `# Persona\n${"p".repeat(CAP * 0.7)}\n\n## Learned\n${"- note\n".repeat(200)}`;
    const h = harness(before, () => textResult(SHORT));
    expect(await h.run()).toBe(false);
    expect(h.seen).toHaveLength(0);
  });

  test("a write that landed while the model was thinking is never overwritten", async () => {
    const before = fileOf(54);
    let path = "";
    const h = harness(before, () => {
      writeFileSync(path, `${before}- A lesson learned meanwhile.\n`);
      return textResult(SHORT);
    });
    path = join(h.deps.workspace, "DELTA.md");
    expect(await h.run()).toBe(false);
    expect(h.read()).toContain("A lesson learned meanwhile.");
  });
});

describe("after a run", () => {
  test("a finished run on a nearly full file triggers the rewrite in the background", async () => {
    const before = fileOf(54);
    const workspace = ws(before);
    let mainCalls = 0;
    const deps = makeDeps(
      async (req) => {
        const sys = req.messages[0]?.content;
        if (typeof sys === "string" && sys.includes("Learned notes")) return textResult(SHORT);
        mainCalls++;
        return textResult("done");
      },
      new Map(),
      { workspace, selfMaxBytes: CAP, allowSelfWrite: true },
    );
    const queue = new Queue(deps);
    const done = await queue.wait(queue.enqueue({ input: "hello" }).id);
    expect(done.status).toBe("done");
    for (let i = 0; i < 50 && readFileSync(join(workspace, "DELTA.md"), "utf8") === before; i++)
      await Bun.sleep(10);
    expect(readFileSync(join(workspace, "DELTA.md"), "utf8")).toContain(SHORT);
    expect(mainCalls).toBe(1);
  });

  test("the gate is the run's own grant: a profile without remember is never rewritten", async () => {
    const before = fileOf(54);
    const workspace = ws(before);
    let calls = 0;
    const deps = makeDeps(
      async () => {
        calls++;
        return textResult("done");
      },
      new Map(),
      { workspace, selfMaxBytes: CAP },
    );
    const queue = new Queue(deps);
    // The safe profile cannot call `remember`, and no flag grants it.
    await queue.wait(queue.enqueue({ input: "hello", metadata: { profile: "safe" } }).id);
    await Bun.sleep(50);
    expect(calls).toBe(1);
    expect(readFileSync(join(workspace, "DELTA.md"), "utf8")).toBe(before);
  });

  test("a trusted lane with no self-write flag is rewritten, and is busy while it happens", async () => {
    // The fleet case the first build missed: self-write comes from the profile, not the flag.
    const before = fileOf(54);
    const workspace = ws(before);
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const deps = makeDeps(
      async (req) => {
        const sys = req.messages[0]?.content;
        if (typeof sys === "string" && sys.includes("Learned notes")) {
          await held;
          return textResult(SHORT);
        }
        return textResult("done");
      },
      new Map(),
      { workspace, selfMaxBytes: CAP }, // allowSelfWrite deliberately unset
    );
    const queue = new Queue(deps);
    const done = await queue.wait(queue.enqueue({ input: "hello" }).id);
    expect(done.status).toBe("done");
    await Bun.sleep(20);
    // No run is active, yet a host must not suspend: the rewrite's model call is in flight.
    expect(queue.activity()).toMatchObject({ busy: true, running: 0, queued: 0 });
    release();
    for (let i = 0; i < 50 && queue.activity().busy; i++) await Bun.sleep(10);
    expect(queue.activity().busy).toBe(false);
    expect(readFileSync(join(workspace, "DELTA.md"), "utf8")).toContain(SHORT);
  });
});
