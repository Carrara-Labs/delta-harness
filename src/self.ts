// SPDX-License-Identifier: Apache-2.0
// DELTA.md — the living self-file: the agent's identity (persona/mission/success)
// AND what it has learned. Human- AND agent-editable. This is the self-learning
// surface: after feedback, the agent rewrites its own DELTA.md (via the `remember`
// tool) so the next run is better. Loaded as a RUN-LOCAL snapshot (run.ts) — read
// once at run start, so a self-edit takes effect on the NEXT run and never mutates
// a run mid-flight. Writes are atomic (temp+rename); a successful self-write snapshots
// the prior version into the `self_revisions` table (in the DB — prod: outside the
// workspace; dev: under the reserved `.delta/` dir) with bounded retention, so a bad
// self-edit is revertible. Writes use an optimistic base-content check, so concurrent
// runs get a mergeable conflict instead of silently losing a note.

import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { type Events, emitUtilityCall, type Spine } from "./events";
import { type ChatMsg, type ChatRequest, type ModelResult, outputCapped } from "./provider";
import { elide } from "./tools";

export type Charter = { persona?: string; mission?: string; success?: string };

/** The one fixed filename — no env knob (codex #23: the convention fixes the name). */
export const SELF_FILE = "DELTA.md";
const CHARS_PER_TOKEN = 4;
/** How many prior versions to keep for revert. Bounded so the table can't grow forever. */
const REVISION_RETAIN = 20;

export function selfPath(workspace: string): string {
  return resolve(workspace, SELF_FILE);
}

/** Read DELTA.md into a run-local snapshot: the verbatim text for the spine (capped
 * only as corruption recovery — write-time rejection is the real size guard) plus its
 * parsed persona/mission/success for reflection's success rubric. Fail-open: no file →
 * no identity block (the neutral base persona stands). */
export async function loadSelf(
  workspace: string,
  maxTokens: number,
): Promise<{ text?: string; charter: Charter; bytes: number; elided: boolean }> {
  let raw = "";
  let onDiskBytes = 0;
  try {
    const f = Bun.file(selfPath(workspace));
    if (await f.exists()) {
      onDiskBytes = f.size;
      if (f.size <= 1_000_000) raw = (await f.text()).trim();
    }
  } catch {
    // unreadable = absent
  }
  if (!raw) {
    // A present-but-over-1MB file is dropped whole — the agent runs with NO self-file at
    // all, the loudest possible integrity failure, so report it as elided pressure rather
    // than the silent bytes:0 that a genuinely absent/empty file gets.
    const tooBig = onDiskBytes > 1_000_000;
    return { charter: {}, bytes: tooBig ? onDiskBytes : 0, elided: tooBig };
  }
  const maxChars = Math.max(1, maxTokens) * CHARS_PER_TOKEN;
  const elided = raw.length > maxChars;
  const text = elided ? elide(raw, maxChars) : raw;
  // Parse the CAPPED text (codex #6): an oversized Success section must not slip into the
  // reflection rubric uncapped — the spine cap has to bound the identity fields too.
  // bytes/elided surface self-file pressure to the caller: an over-cap file is a silent
  // integrity failure (the agent runs with a hole cut out of its own identity) that the
  // 2026-07-30 effort lab found live in a production bundle.
  return {
    text,
    charter: parseCharterMarkdown(text),
    bytes: Buffer.byteLength(raw, "utf8"),
    elided,
  };
}

/** The engine-owned spine section headers (see buildSpine). A hand-authored DELTA.md
 * never contains these: the engine wraps DELTA.md's body UNDER `# You` and renders
 * `# Delta` / `# Norms` / `# Tools` / `# Policy` / `# Context` itself. If a `remember`
 * payload carries ≥2 of them, the model has echoed its whole system prompt back as "the new
 * file" — a real failure seen with gpt-5.6-sol (it copied the entire spine into DELTA.md,
 * which would then nest the spine inside itself next run). Two-header threshold so a
 * legit persona that happens to use one of these words as a heading isn't a false trip. */
const SPINE_HEADERS = ["# Delta", "# Norms", "# Context", "# You", "# Policy", "# Tools"];
export function looksLikeSpineEcho(content: string): boolean {
  // trim() (not trimEnd): Markdown allows a heading indented up to 3 spaces, so an echo
  // that arrives space-indented must still be caught (codex #2).
  const lines = new Set(content.split("\n").map((l) => l.trim()));
  return SPINE_HEADERS.filter((h) => lines.has(h)).length >= 2;
}

export type WriteSelfResult = {
  ok: boolean;
  error?: string;
  bytes?: number;
  /** Set when the write was refused because DELTA.md changed since the caller read it. */
  conflict?: boolean;
  /** On a conflict, the CURRENT on-disk content, so the caller can merge and retry. */
  current?: string;
  /** Set when the write was refused for SIZE (A-4a): the exact numbers plus the current on-disk
   * file. Structured so each surface renders what its audience needs — the `remember` tool
   * builds an actionable model-facing message from these; the Cockpit keeps the short `error`.
   * Precedent: `self_conflict` above already hands back the current file. */
  overCap?: { attempted: number; cap: number; overBy: number; current: string };
  /** On success, the content actually ON DISK — differs from the caller's `content` after an
   * append-append auto-merge (C2). Callers tracking a merge base must advance to THIS, not to
   * what they sent, or the run's next remember conflicts with its own successful write. */
  landed?: string;
};

/** Atomically replace DELTA.md with `content`, after snapshotting the current version.
 * Rejects oversized content at WRITE time (codex #16) — the always-on file can't be
 * allowed to grow the spine unbounded. Temp-file + rename means a crash mid-write can
 * never leave a truncated/empty DELTA.md (codex #7).
 *
 * Optimistic concurrency: `remember` sends the FULL new file computed from the version the run
 * read at hydration, so two concurrent runs would each build off the same base and the second
 * would silently drop the first's edit (lost update). Pass `base` = the content the caller read;
 * if DELTA.md has since diverged, the write is REFUSED with the current content so the caller can
 * merge its change on top and retry, instead of clobbering. (writeSelf is synchronous — its own
 * read-check-write can't interleave — so no lock is needed; the race is purely across runs.) */
export function writeSelf(
  db: Database,
  workspace: string,
  content: string,
  maxBytes: number,
  base?: string,
): WriteSelfResult {
  const bytes = Buffer.byteLength(content, "utf8");
  const abs = selfPath(workspace);
  const before = existsSync(abs) ? safeRead(abs) : "";
  if (bytes > maxBytes)
    return {
      ok: false,
      error: `DELTA.md would be ${bytes} bytes (cap ${maxBytes}) — compact your notes and rewrite the whole file smaller. It rides in every prompt, so it must stay lean.`,
      overCap: { attempted: bytes, cap: maxBytes, overBy: bytes - maxBytes, current: before },
    };
  // Idempotent (codex #2): a same-content re-fire (e.g. crash-resume of the `remember`
  // tool) is a no-op — no rewrite, no duplicate revision.
  if (before === content) return { ok: true, bytes, landed: before };
  // Lost-update guard: the file moved on under us since the caller read `base`.
  if (base !== undefined && before !== base) {
    // C2 (0.2.16): the measured collision shape (48 on the fleet) is two runs both APPENDING
    // to the same base — learned lines. When BOTH edits are pure appends the merge is
    // mechanical and lossless (disk's suffix, then ours); billing a model turn to concatenate
    // two suffixes was pure waste. Anything else — either side rewrote — keeps the conflict
    // contract: auto-merge never guesses. The recursive call re-runs the cap check on the
    // merged size and re-reads disk; writeSelf is synchronous, so the fresh base cannot move
    // again mid-call and the recursion terminates at depth one.
    if (base && content.startsWith(base) && before.startsWith(base)) {
      const suffix = content.slice(base.length);
      // Crash-replay idempotency (codex 0.2.16 BLOCKER): `remember` is idempotent:true, so the
      // journal may re-fire this exact call after a crash that landed the filesystem write but
      // not the journal row. If OUR suffix is already the tail of the file, the append has
      // landed — acknowledge it, never apply it twice. (Also correctly no-ops a concurrent run
      // that appended the identical lesson.)
      if (before.endsWith(suffix))
        return { ok: true, bytes: Buffer.byteLength(before, "utf8"), landed: before };
      const merged = before + suffix;
      if (Buffer.byteLength(merged, "utf8") <= maxBytes)
        return writeSelf(db, workspace, merged, maxBytes, before);
    }
    return {
      ok: false,
      conflict: true,
      current: before,
      error:
        "DELTA.md was updated by another run since you read it — your change was NOT saved to avoid overwriting theirs. Re-apply your change on top of the CURRENT version below, then call remember again:\n\n" +
        before,
    };
  }
  // Collision-resistant temp (codex #4): Date.now() alone collides under a same-ms double
  // write; add randomness and create it EXCLUSIVELY so two writers can't share a temp.
  const tmp = `${abs}.${Date.now()}.${Math.floor(Math.random() * 1e9)}.tmp`;
  try {
    writeFileSync(tmp, content, { flag: "wx" });
    renameSync(tmp, abs); // atomic on the same filesystem — never a partial file
  } catch (e) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {}
    return { ok: false, error: `could not write DELTA.md: ${String(e)}` };
  }
  // Snapshot the prior version only AFTER a successful rename (codex #3): a failed write
  // must not evict a good old revision via retention pruning.
  if (before) snapshot(db, before);
  return { ok: true, bytes, landed: content };
}

/** The Learned section of a DELTA.md: everything under the first `Learned` heading, up to the
 * next heading of the same or a higher level. `head` ends with the heading line; `tail` starts
 * at that next heading (empty when Learned is the last section). */
function splitLearned(
  raw: string,
): { head: string; notes: string; tail: string; level: number } | null {
  const lines = raw.split("\n");
  const at = lines.findIndex((l) => /^ {0,3}#{1,4}\s*learned\b/i.test(l));
  if (at < 0) return null;
  const level = headingLevel(lines[at] as string);
  const rest = lines.slice(at + 1);
  const end = rest.findIndex((l) => closesSection(l, level));
  return {
    head: `${lines.slice(0, at + 1).join("\n")}\n`,
    notes: (end < 0 ? rest : rest.slice(0, end)).join("\n"),
    tail: end < 0 ? "" : rest.slice(end).join("\n"),
    level,
  };
}

/** A heading's level, in every form the file's readers accept: up to three leading spaces
 * (Markdown) and no space required after the hashes (`parseCharterMarkdown` takes `#Mission`).
 * 0 = not a heading. Erring toward "heading" is the safe side here: it can only shrink what
 * the rewrite may touch. */
const headingLevel = (line: string): number => /^ {0,3}(#+)/.exec(line)?.[1]?.length ?? 0;
const closesSection = (line: string, level: number): boolean => {
  const l = headingLevel(line);
  return l > 0 && l <= level;
};

const COMPACT_AT = 0.9; // of the cap: the line the self.pressure warning already draws
const COMPACT_TO = 0.6; // the target, so one rewrite buys many runs of room to learn
const COMPACT_ACCEPT = 0.8; // an answer that leaves the file above this did not do the job
/** Where the lessons a rewrite dropped are kept, beside the self-file: a plain file the agent
 * can read and search, and that only the engine writes. */
export const SELF_ARCHIVE = "DELTA.archive.md";
const ARCHIVE_MAX = 256_000; // bytes; the oldest rewrites go first
/** The one line a rewrite keeps at the top of the notes. Without it the archive is a file the
 * agent has no reason to open (measured: 6 of 8 runs found a dropped request shape without
 * the line, 8 of 8 with it). */
const ARCHIVE_NOTE = `- **Lessons dropped from this file to make room are kept in \`${SELF_ARCHIVE}\`.** Search it before working out again a name, a request shape or a limit you may have known.`;
const withoutNote = (notes: string): string =>
  notes
    .split("\n")
    .filter((l) => l.trim() !== ARCHIVE_NOTE)
    .join("\n");

/** Set aside, never drop: every line of the old notes that the new ones no longer hold goes to
 * the archive under a dated heading, in its original words. A rewrite sheds a few exact values
 * each time (seen on the fleet: request shapes, limits, a path), and on a busy lane it runs
 * daily; this turns that loss into a search. Returns how many lines were added. Best-effort. */
function archiveDropped(workspace: string, before: string, after: string): number {
  try {
    const abs = resolve(workspace, SELF_ARCHIVE);
    const old = existsSync(abs) ? safeRead(abs) : "";
    const have = new Set([...after.split("\n"), ...old.split("\n")].map((l) => l.trim()));
    const gone = before.split("\n").filter((l) => l.trim() && !have.has(l.trim()));
    if (!gone.length) return 0;
    const title = `# Lessons dropped from ${SELF_FILE} to make room\n`;
    let body = `${old.startsWith(title) ? old.slice(title.length) : old}\n## ${new Date().toISOString().slice(0, 10)}\n${gone.join("\n")}\n`;
    // Over the bound, cut at the first dated heading that leaves the rest under it.
    if (Buffer.byteLength(body, "utf8") > ARCHIVE_MAX) {
      const at = body.indexOf("\n## ", body.length - ARCHIVE_MAX);
      body = at < 0 ? body.slice(-ARCHIVE_MAX) : body.slice(at);
    }
    const tmp = `${abs}.${process.pid}.tmp`;
    writeFileSync(tmp, title + body);
    renameSync(tmp, abs);
    return gone.length;
  } catch {
    return 0;
  }
}

/** Files whose rewrite the model ANSWERED and the checks refused, by content hash: a file the
 * model cannot shrink must not cost a call after every run. A call that failed outright (the
 * provider was down, the machine was suspended under it) is not recorded, so the next finished
 * run tries again. Process-local; a restart tries once more. */
const compactTried = new Set<string>();

/** A nearly full DELTA.md refuses every `remember`, and one pushed over the cap from outside is
 * cut in the middle of every prompt: either way the agent has stopped learning. After a run, the
 * agent's own model rewrites its Learned notes shorter. Three limits hold by construction: only
 * the Learned section can change (the identity above it and any section after it are
 * reassembled byte for byte); the write goes through `writeSelf` with the file it read as base,
 * so a `remember` that landed meanwhile wins and the old version is kept as a revision; and an
 * answer that is empty, not short enough, or shaped like a section or a whole prompt is dropped.
 * What the rewrite drops is not lost: it goes to `DELTA.archive.md`, and one line at the top of
 * the notes says so. Returns whether the file was rewritten. Background, best-effort: it never
 * throws. */
export async function compactSelf(
  deps: {
    db: Database;
    events: Events;
    chat: (req: ChatRequest) => Promise<ModelResult>;
    workspace: string;
    selfMaxBytes?: number;
  },
  spine: Spine,
): Promise<boolean> {
  try {
    const cap = deps.selfMaxBytes ?? 3200;
    const ws = resolve(deps.workspace);
    const size = (s: string) => Buffer.byteLength(s, "utf8");
    const raw = currentSelf(ws);
    if (size(raw) < cap * COMPACT_AT || size(raw) > 1_000_000) return false;
    const part = splitLearned(raw);
    if (!part) return false;
    // What the notes may weigh for the whole file to land on the target. No room means the
    // operator's own text fills the file: a config problem no rewrite of the notes can fix.
    // The archive line is the engine's: the model never sees it, and its bytes are reserved.
    const mine = withoutNote(part.notes);
    const room =
      Math.floor(cap * COMPACT_TO) - size(part.head) - size(part.tail) - size(ARCHIVE_NOTE) - 1;
    if (room < 200 || room >= size(mine)) return false;
    const key = String(Bun.hash(raw));
    if (compactTried.has(key)) return false;

    const have = size(mine);
    const ask: ChatMsg[] = [
      {
        role: "system",
        content:
          "You are rewriting the Learned notes in your own DELTA.md, the file that rides in every prompt you get. It is nearly full, so you cannot learn anything new until the notes are shorter.",
      },
      {
        role: "user",
        content: `Your identity, for reference only (do not repeat it):\n\n${part.head}\nYour Learned notes as they stand:\n\n${mine}\n\n---\nThe notes are ${have} bytes. They must come down to at most ${room} bytes, about ${Math.round((room / have) * 100)}% of what they are now. That is a hard limit, not a goal.\nFirst merge duplicates and drop what is stale, was a one-off, or is already said by another line or by your identity. If that is not enough, and it may not be, choose: keep whole the lessons you would most regret losing, and drop the others entirely. What you cannot work out again comes first: an exact name, an argument or request shape, a number, a limit you found by failing. A principle your identity already states comes last. A dropped lesson costs less than every lesson blurred. Stay close to the original wording of what you keep: do not invent, generalise or soften.\nReply with the new notes only, in the same format, with no heading and no preamble.`,
      },
    ];
    // Why the answer cannot be written, or null. Two tries: a model cannot count bytes, so when
    // the first answer is only too long it is told by how much, once, as `remember` does.
    let why: "too_long" | "cut_off" | "empty" | "shape" | null = null;
    let next = "";
    let notes = "";
    const assemble = (noted: boolean) =>
      `${part.head}${noted ? `${ARCHIVE_NOTE}\n` : ""}${notes}\n${part.tail ? `\n${part.tail}` : ""}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      // No output cap of its own: on a model that thinks, a cap sized to the answer is spent on
      // the thinking and the notes come back cut (seen live: 1,447 of 1,447 tokens used, 300
      // bytes of notes). The answer is judged by its size below, not bounded here.
      const result = await deps.chat({ messages: ask });
      emitUtilityCall(deps.events, spine, "self_compact", result);
      // Nothing is learned about the file from a call that failed: the next run tries again.
      if (!result.ok) return false;
      notes = withoutNote(result.message.content ?? "").trim();
      next = assemble(true);
      why = outputCapped(result.finishReason)
        ? "cut_off" // a fragment: writing it would drop every lesson the model had not reached
        : !notes
          ? "empty"
          : looksLikeSpineEcho(notes) ||
              notes.split("\n").some((l) => closesSection(l, part.level)) ||
              // A deeper heading such as `### Mission` would pass the line above and still be
              // read back as identity. Whatever the notes say, the parsed identity must not move.
              JSON.stringify(parseCharterMarkdown(next)) !==
                JSON.stringify(parseCharterMarkdown(raw))
            ? "shape"
            : size(next) > cap * COMPACT_ACCEPT
              ? "too_long"
              : null;
      if (why !== "too_long") break;
      ask.push(
        { role: "assistant", content: notes },
        {
          role: "user",
          content: `That is ${size(notes)} bytes; the limit is ${room}. Drop whole lessons until it fits: principles first, exact names, shapes and numbers last. Reply with the notes only.`,
        },
      );
    }
    if (why) {
      // Refused, and said so: an operator must be able to tell "did not fire" from "fired and
      // was refused", and a file this full refuses every later `remember`.
      if (compactTried.size > 100) compactTried.clear();
      compactTried.add(key);
      deps.events.emit("self.compact_refused", spine, {
        reason: why,
        before: size(raw),
        bytes: size(next),
        cap,
      });
      console.error(
        `[self] DELTA.md rewrite refused (${why}): the notes came back at ${size(next)}B for the whole file against ${Math.floor(cap * COMPACT_ACCEPT)}B accepted; the file stays at ${size(raw)}B of ${cap}B and will refuse new lessons — raise DELTA_SELF_MAX_TOKENS or slim the file`,
      );
      return false;
    }
    // Archive first: a line the file no longer holds must already be findable. If the archive
    // could not be written and none exists, the notes go out without a line that points nowhere.
    const archived = archiveDropped(ws, mine, notes);
    if (!existsSync(resolve(ws, SELF_ARCHIVE))) next = assemble(false);
    if (!writeSelf(deps.db, ws, next, cap, raw).ok) return false;
    deps.events.emit("self.compacted", spine, {
      before: size(raw),
      bytes: size(next),
      cap,
      archived,
    });
    return true;
  } catch {
    return false;
  }
}

export type Revision = { id: number; ts: number; content: string };

/** Current DELTA.md content (for the Cockpit diff). */
export function currentSelf(workspace: string): string {
  const abs = selfPath(workspace);
  return existsSync(abs) ? safeRead(abs) : "";
}

/** Prior versions, newest first (for the Cockpit revert UI). */
export function listRevisions(db: Database, limit = REVISION_RETAIN): Revision[] {
  return db
    .query("SELECT id, ts, content FROM self_revisions ORDER BY id DESC LIMIT ?")
    .all(limit) as Revision[];
}

/** Restore a prior version. Goes through writeSelf, so the current (pre-revert) text is
 * itself snapshotted first — revert is undoable. */
export function revertSelf(
  db: Database,
  workspace: string,
  revisionId: number,
  maxBytes: number,
): WriteSelfResult {
  const row = db.query("SELECT content FROM self_revisions WHERE id = ?").get(revisionId) as {
    content: string;
  } | null;
  if (!row) return { ok: false, error: `no such revision: ${revisionId}` };
  return writeSelf(db, workspace, row.content, maxBytes);
}

function snapshot(db: Database, content: string): void {
  db.query("INSERT INTO self_revisions (ts, content) VALUES (?, ?)").run(Date.now(), content);
  // Bounded retention — keep only the most recent REVISION_RETAIN rows.
  db.query(
    "DELETE FROM self_revisions WHERE id NOT IN (SELECT id FROM self_revisions ORDER BY id DESC LIMIT ?)",
  ).run(REVISION_RETAIN);
}

function safeRead(abs: string): string {
  try {
    return readFileSync(abs, "utf8");
  } catch {
    return "";
  }
}

/** Parse DELTA.md's identity sections (persona / mission / success) for reflection's
 * success rubric. Sections are keyed by heading keyword; a headingless file is taken
 * whole as the persona. Learned-notes sections are simply ignored here (they ride the
 * spine verbatim via loadSelf's `text`, not parsed). */
export function parseCharterMarkdown(text: string): Charter {
  const buf: Record<keyof Charter, string[]> = { persona: [], mission: [], success: [] };
  let cur: keyof Charter | null = null;
  let sawHeading = false;
  for (const line of text.split("\n")) {
    const h = line.match(/^#{1,4}\s*(.+?)\s*$/);
    if (h) {
      const t = (h[1] as string).toLowerCase();
      cur = /persona|role|who/.test(t)
        ? "persona"
        : /mission|goal|objective/.test(t)
          ? "mission"
          : /success|done|winning/.test(t)
            ? "success"
            : null;
      sawHeading = true;
      continue;
    }
    if (cur) buf[cur].push(line);
  }
  if (!sawHeading) {
    const whole = text.trim();
    return whole ? { persona: whole } : {};
  }
  const out: Charter = {};
  for (const k of ["persona", "mission", "success"] as const) {
    const v = buf[k].join("\n").trim();
    if (v) out[k] = v;
  }
  return out;
}
