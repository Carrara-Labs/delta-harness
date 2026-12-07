// SPDX-License-Identifier: Apache-2.0
// The two local conveniences (spec §2–3). Deliberately thin — they add NO
// execution behavior:
//   delta dev <dir>  — a launcher: load the project's delta.env, bind loopback,
//                      boot the ORDINARY daemon (byte-identical to prod) as a child,
//                      open the browser at /dev.
//   delta send "…"   — a pure HTTP client over the seam: POST /v1/tasks, then tail
//                      /v1/dev/stream as JSONL (what a coding agent parses directly).

import { existsSync, mkdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { resolve } from "node:path";
import { applyBundle } from "./bundle";
import type { Config } from "./config";
import { NEUTRAL_VOCAB } from "./vocab";

type Argv = { flags: Set<string>; opts: Record<string, string>; positional: string[] };

/** Minimal argv parser: `--flag`, `--key value` / `--key=value`, and positionals. */
function parseArgv(argv: string[]): Argv {
  const flags = new Set<string>();
  const opts: Record<string, string> = {};
  const positional: string[] = [];
  const valued = new Set(["port", "run", "since"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a.startsWith("--")) {
      const [k, inline] = a.slice(2).split(/=(.*)/s);
      const key = k as string;
      if (inline !== undefined) opts[key] = inline;
      else if (valued.has(key) && i + 1 < argv.length) opts[key] = argv[++i] as string;
      else flags.add(key);
    } else positional.push(a);
  }
  return { flags, opts, positional };
}

/** Parse a `KEY=value` env file — quotes stripped, `#` comments and blanks skipped.
 *  A value may itself contain `=`. Never throws (a missing/garbled line is skipped). */
function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
      val = val.slice(1, -1);
    out[key] = val;
  }
  return out;
}

/** Grab an ephemeral free port by binding :0 and releasing it. A tiny TOCTOU
 *  window remains before the daemon binds — acceptable for local dev. */
function freePort(): number {
  const s = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = s.port ?? 0;
  s.stop(true);
  return port;
}

function openBrowser(url: string): void {
  const cmd =
    process.platform === "darwin"
      ? ["open", url]
      : process.platform === "win32"
        ? ["cmd", "/c", "start", "", url]
        : ["xdg-open", url];
  try {
    Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" }).unref();
  } catch {
    // best-effort — print the URL either way (the caller does)
  }
}

/** `delta dev <dir> [--port N] [--open|--no-open]` (spec §2.2). Spawns the ordinary
 *  daemon with the project env applied; parity holds because the child IS `delta`. */
export async function cliDev(argv: string[], selfCmd: string[]): Promise<number> {
  const { flags, opts, positional } = parseArgv(argv);
  const dir = resolve(positional[0] ?? ".");
  const port = opts.port ? Number(opts.port) : freePort();
  const shouldOpen = !flags.has("no-open");

  // Load the project's delta.env, then overlay the launcher's resolved defaults.
  // process.env is the base so PATH/HOME/etc. survive; the env file configures the agent.
  const envFile = resolve(dir, "delta.env");
  const fileEnv = existsSync(envFile) ? parseEnvFile(readFileSync(envFile, "utf8")) : {};
  const env: Record<string, string> = { ...(process.env as Record<string, string>), ...fileEnv };
  // Defaults relative to the project dir (spec §2.1); an explicit delta.env value wins.
  // The workspace root IS the project dir — that's where the daemon reads DELTA.md /
  // POLICY.md / vocab.json and writes inbox/outbox (matches the bundle loading).
  env.DELTA_WORKSPACE = fileEnv.DELTA_WORKSPACE ? resolve(dir, fileEnv.DELTA_WORKSPACE) : dir;
  // Daemon state lives in a hidden .delta/ subdir, NOT the workspace root — so the Files
  // tab (and the agent's own list_dir) show only the agent's real files, not delta.db/-wal/
  // -shm. Mirrors prod, where DELTA_DB (data/) and DELTA_WORKSPACE (workspace/) are separate.
  env.DELTA_DB = fileEnv.DELTA_DB
    ? resolve(dir, fileEnv.DELTA_DB)
    : resolve(dir, ".delta/delta.db");
  env.PORT = String(port);
  env.DELTA_BIND = env.DELTA_BIND ?? "127.0.0.1"; // loopback — the only difference from prod
  env.DELTA_INSPECT_WRITE = env.DELTA_INSPECT_WRITE ?? "1"; // enable in-browser editing locally
  env.DELTA_CAPTURE_CALLS = env.DELTA_CAPTURE_CALLS ?? "1"; // capture true-to-life per-call input

  const url = `http://localhost:${port}/dev`;
  console.error(`delta dev · ${dir} · Cockpit → ${url}`);
  const child = Bun.spawn([...selfCmd], { env, stdout: "inherit", stderr: "inherit" });
  // Give the daemon a beat to bind before opening the browser at /dev.
  if (shouldOpen) {
    await Bun.sleep(400);
    openBrowser(url);
  }
  const onSignal = () => child.kill();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  return await child.exited;
}

/** `delta send [--port N] [--json] "<input>"` (spec §3.2). Streams the firehose as
 *  JSONL by default (one envelope per line); `--json` prints just the terminal answer. */
export async function cliSend(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  const { flags, opts, positional } = parseArgv(argv);
  const input = positional.join(" ").trim();
  if (!input) {
    console.error('usage: delta send [--port N] [--json] "<input>"');
    return 2;
  }
  const port = opts.port ?? env.PORT ?? "8080";
  const url = (p: string) => `http://localhost:${port}${p}`;
  const controlAuth: Record<string, string> = env.DELTA_CONTROL_TOKEN
    ? { authorization: `Bearer ${env.DELTA_CONTROL_TOKEN}` }
    : {};
  const inspectAuth: Record<string, string> = env.DELTA_INSPECT_TOKEN
    ? { authorization: `Bearer ${env.DELTA_INSPECT_TOKEN}` }
    : {};

  try {
    if (flags.has("json")) {
      // Sync: one terminal Responses payload.
      const res = await fetch(url("/v1/responses"), {
        method: "POST",
        headers: { "content-type": "application/json", ...controlAuth },
        body: JSON.stringify({ input }),
      });
      const body = (await res.json()) as { output_text?: string };
      if (!res.ok) {
        console.error(JSON.stringify(body));
        return 1;
      }
      console.log(body.output_text ?? "");
      return 0;
    }

    // Async + stream: start the task, then tail its firehose as JSONL.
    const started = await fetch(url("/v1/tasks"), {
      method: "POST",
      headers: { "content-type": "application/json", ...controlAuth },
      body: JSON.stringify({ input }),
    });
    const task = (await started.json()) as { id?: string; error?: { message: string } };
    if (!started.ok || !task.id) {
      console.error(task.error?.message ?? `failed to start task (${started.status})`);
      return 1;
    }
    console.error(`run ${task.id} → streaming`);
    const stream = await fetch(url(`/v1/dev/stream?run=${task.id}&live=1`), {
      headers: { ...inspectAuth },
    });
    if (!stream.ok || !stream.body) {
      console.error(`stream failed (${stream.status})`);
      return 1;
    }
    // The server closes the stream on this run's run.finished, so tailing ends on its own.
    return await tailSSE(stream.body, task.id);
  } catch (e) {
    console.error(`delta send: ${String(e)}`);
    return 1;
  }
}

/** Read an SSE body and print each `data:` payload as one JSONL line. Returns a nonzero
 *  code if a watched run finished non-`done` (`untilRun` scopes that check to one run). */
async function tailSSE(body: ReadableStream<Uint8Array>, untilRun?: string): Promise<number> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let failed = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const parts = buf.split("\n\n");
    buf = parts.pop() ?? "";
    for (const part of parts) {
      const data = part
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .join("");
      if (!data) continue;
      console.log(data);
      try {
        const ev = JSON.parse(data) as {
          type?: string;
          run_id?: string;
          data?: { status?: string };
        };
        if (
          ev.type === "run.finished" &&
          (!untilRun || ev.run_id === untilRun) &&
          ev.data?.status &&
          ev.data.status !== "done"
        )
          failed = true;
      } catch {}
    }
  }
  return failed ? 1 : 0;
}

/** `delta watch [--port N] [--run <id>] [--since <n>]` — tail the global firehose as
 *  JSONL without starting a run (the "follow everything" companion to `delta send`). */
export async function cliWatch(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  const { opts } = parseArgv(argv);
  const port = opts.port ?? env.PORT ?? "8080";
  const inspectAuth: Record<string, string> = env.DELTA_INSPECT_TOKEN
    ? { authorization: `Bearer ${env.DELTA_INSPECT_TOKEN}` }
    : {};
  const params = new URLSearchParams({ since: opts.since ?? "0", live: "1" });
  if (opts.run) params.set("run", opts.run);
  try {
    const res = await fetch(`http://localhost:${port}/v1/dev/stream?${params}`, {
      headers: inspectAuth,
    });
    if (!res.ok || !res.body) {
      console.error(`watch failed (${res.status})`);
      return 1;
    }
    console.error(`watching :${port}${opts.run ? ` run ${opts.run}` : ""} — Ctrl-C to stop`);
    return await tailSSE(res.body, opts.run);
  } catch (e) {
    console.error(`delta watch: ${String(e)}`);
    return 1;
  }
}

/** `delta init <dir>` — scaffold a bundle: a commented delta.env, a starter vocab.json,
 *  DELTA.md (the living self-file: identity + a ## Learned section the agent extends),
 *  and POLICY.md (the fixed operating contract). Never overwrites an existing file. */
export async function cliInit(argv: string[]): Promise<number> {
  const { positional } = parseArgv(argv);
  const dir = positional[0];
  if (!dir) {
    console.error("usage: delta init <dir>");
    return 2;
  }
  const root = resolve(dir);
  mkdirSync(root, { recursive: true });
  const wrote: string[] = [];
  let failed = false;
  const put = (name: string, body: string) => {
    try {
      // Exclusive create ("wx"): atomically refuses if the file exists (no TOCTOU) and
      // won't follow a dangling symlink out of the bundle.
      writeFileSync(resolve(root, name), body, { flag: "wx" });
      wrote.push(name);
    } catch (e) {
      // An existing file is expected (never clobber). ANY other error (perms, disk,
      // bad path) is real — report it and fail, don't claim a scaffold that didn't land.
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") {
        console.error(`delta init: could not write ${name} — ${String(e)}`);
        failed = true;
      }
    }
  };
  put("delta.env", DELTA_ENV_TEMPLATE);
  put("vocab.json", `${JSON.stringify(NEUTRAL_VOCAB, null, 2)}\n`);
  put("DELTA.md", DELTA_MD_TEMPLATE);
  put("POLICY.md", POLICY_MD_TEMPLATE);
  put("PROMPT_CONTEXT.md", PROMPT_CONTEXT_MD_TEMPLATE);
  if (failed) return 1;
  console.error(
    wrote.length
      ? `delta init · ${dir} — wrote ${wrote.join(", ")}. Edit delta.env + DELTA.md + POLICY.md, then: delta dev ${dir}`
      : `delta init · ${dir} — already scaffolded (nothing overwritten).`,
  );
  return 0;
}

/** `delta bundle apply` — re-seed the FIXED operator files (POLICY.md / vocab.json /
 * PROMPT_CONTEXT.md) from their base64 env vars on a live machine, without the fragile
 * fly-machine dance and WITHOUT ever touching the agent's learned DELTA.md (A12). Validate-all
 * then swap-all; a bad payload is refused with a clear reason and nothing is written. */
export async function cliBundle(argv: string[], cfg: Config): Promise<number> {
  if (argv[0] !== "apply") {
    console.error("usage: delta bundle apply");
    return 2;
  }
  try {
    const { applied, skipped } = applyBundle(cfg.workspace, cfg.policyMaxTokens);
    if (applied.length === 0)
      console.error(
        `delta bundle apply — nothing to apply (no fixed bundle env vars set; ${skipped.join(", ")} left as-is).`,
      );
    else
      console.error(
        `delta bundle apply — re-seeded ${applied.join(", ")} from env (DELTA.md untouched).`,
      );
    return 0;
  } catch (e) {
    console.error(
      `delta bundle apply — refused, nothing written: ${e instanceof Error ? e.message : String(e)}`,
    );
    return 1;
  }
}

const DELTA_ENV_TEMPLATE = `# delta bundle — the local config for ONE agent. Fill these, then: delta dev .
# delta dev reads this file; the direct daemon does not. Local state defaults to .delta/.

# Model (required to think). An OpenRouter key, or your own OpenAI-compatible endpoint.
OPENROUTER_API_KEY=
# DELTA_MODEL_PRIMARY=anthropic/claude-sonnet-5
# MODEL_BASE_URL=https://openrouter.ai/api/v1

# A stable id so this agent's local memory never bleeds into another's.
DELTA_AGENT_ID=

# Your product's backends (the tools the agent acts through), as an MCP server array.
# The vocab.json coreVerbs bind by the <server>__<verb> suffix.
# DELTA_MCP_SERVERS=[{"name":"myproduct","transport":"http","url":"https://mcp.example/rpc","headers":{"authorization":"Bearer …"}}]

# Turn on the reflect/learning loop once your backends are wired.
# DELTA_REFLECT=1
`;

// DELTA.md — the living self-file. Human- AND agent-editable: the agent extends the
// ## Learned section via the `remember` tool as it gets feedback. Identity on top.
const DELTA_MD_TEMPLATE = `# Persona

You are <Name>, a <role> operator. You <what you do and for whom>.

# Mission

<the standing goal this agent exists to advance>

# Success

<the concrete outcome that means you did well>

# Learned

<!-- You maintain this section yourself. When feedback teaches you something durable,
     record it here (via the remember tool) so your next run is better. Keep it lean. -->
`;

// POLICY.md is fixed, highest-priority prompt guidance. Normal file tools and `remember`
// cannot edit its workspace-root path, but it is not an authorization boundary or an OS
// sandbox. Starts empty so the embedded review-rail guidance can apply when available.
const POLICY_MD_TEMPLATE = `# Policy

<!-- Highest-priority prompt guidance for this agent. It renders last in the system prompt.
     Enforce real permissions in tools, gateways, and approval systems. Leave this file
     comment-only to use the embedded review-rail guidance when that rail is available.
     Example guidance:

- Never send external email without a human approving the draft first.
- Escalate anything involving a refund over $500 instead of acting.
-->
`;

// PROMPT_CONTEXT.md — optional dynamic context. Two sections; ## Stable rides the cached
// spine (boot-stable vars), ## Turn is re-rendered every turn (volatile vars). Built-in
// vars: {{engine.version}} {{agent.id}} {{profile}} (stable); {{model}} {{now.iso}}
// {{now.date}} {{now.tz}} and any {{request.<key>}} the caller passes in metadata.context
// (turn). Delete this file to inject nothing.
const PROMPT_CONTEXT_MD_TEMPLATE = `## Stable
Engine delta {{engine.version}} · agent {{agent.id}} · profile {{profile}}

## Turn
Current model: {{model}} · now: {{now.iso}} ({{now.tz}})
Requester (when provided): {{request.city}}, {{request.country}} · IP {{request.ip}}
`;

/** `delta judge test <fixture.json>`: with no network, print what the judge lane would do for one
 * tool result under the current `judge.json`: the matched policy, the ask as the judge would read
 * it (thread included), the rows it resolved, the exact first request that would leave the box,
 * and the whole-result size and reserve. Fixture: `{tool, args?, input, prior_inputs?, result, judge?}`
 * where `result` and `judge` are a value or a path; `judge` falls back to `DELTA_JUDGE_JSON_B64`,
 * then `./judge.json`. Every string is scrubbed like on the daemon (the key, when set, is
 * registered first). Nothing is charged, nothing is sent. */
export async function cliJudgeTest(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const {
    getPath,
    kindMatches,
    liveRows,
    outboundChars,
    estimateOutbound,
    parseJudgeFile,
    policyApplies,
    policyFor,
    resolveRows,
    resolveThreadAsk,
    buildRequest,
    JUDGE_DEFAULTS,
  } = await import("./judge");
  const { registerSecretValue, scrubText } = await import("./scrub");
  const { chatProvider } = await import("./judge-providers");
  const path = argv[0];
  if (!path || argv.includes("--help")) {
    console.error(
      "usage: delta judge test <fixture.json>  (fixture: {tool, input, prior_inputs?, result, judge?})",
    );
    return 2;
  }
  const load = (v: unknown, what: string): unknown => {
    if (typeof v !== "string") return v;
    try {
      return JSON.parse(readFileSync(resolve(v), "utf8"));
    } catch (e) {
      throw new Error(`${what}: cannot read ${v}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  // Everything printed goes through the same scrub as a daemon event: keys, values, errors.
  const scrubAll = (v: unknown): unknown =>
    typeof v === "string"
      ? scrubText(v)
      : Array.isArray(v)
        ? v.map(scrubAll)
        : v && typeof v === "object"
          ? Object.fromEntries(Object.entries(v).map(([k, x]) => [scrubText(k), scrubAll(x)]))
          : v;
  const print = (o: unknown) => console.log(JSON.stringify(scrubAll(o), null, 2));
  // The daemon's normalization (config.ts): trimmed, whitespace-only = missing, none in safe mode.
  const safeMode = env.DELTA_SAFE_MODE === "1";
  const key = safeMode ? undefined : env.DELTA_JUDGE_KEY?.trim() || undefined;
  try {
    if (key) registerSecretValue("DELTA_JUDGE_KEY", key);
    const fx = load(path, "fixture") as Record<string, unknown>;
    const rawJudge =
      fx.judge !== undefined
        ? typeof fx.judge === "string"
          ? readFileSync(resolve(fx.judge), "utf8")
          : JSON.stringify(fx.judge)
        : env.DELTA_JUDGE_JSON_B64
          ? Buffer.from(env.DELTA_JUDGE_JSON_B64, "base64").toString("utf8")
          : readFileSync(resolve("judge.json"), "utf8");
    const file = parseJudgeFile(rawJudge);
    const tool = String(fx.tool ?? "");
    const price =
      Number(env.DELTA_JUDGE_PRICE_PER_MTOK) > 0 ? Number(env.DELTA_JUDGE_PRICE_PER_MTOK) : 0.042;
    const spec = file.provider ?? { kind: "typesafe" as const };
    const chatModel =
      spec.kind === "chat"
        ? (spec.model ??
          env.DELTA_JUDGE_MODEL?.trim() ??
          env.DELTA_UTILITY_MODEL ??
          "anthropic/claude-haiku-4.5")
        : undefined;
    const provider = chatModel
      ? chatProvider({ model: chatModel, providers: [], timeoutMs: 0 })
      : { estimateUsd: (chars: number) => (chars / 3) * (price / 1e6) };
    const out: Record<string, unknown> = {
      safe_mode: safeMode ? "ON (DELTA_SAFE_MODE=1: the lane would not exist)" : "off",
      provider: chatModel ? `chat (${chatModel}, the operator's own providers)` : "typesafe",
      ...(chatModel
        ? {}
        : {
            egress:
              env.DELTA_JUDGE_EGRESS === "1"
                ? "authorized"
                : "OFF (DELTA_JUDGE_EGRESS is not 1: the lane would not exist)",
            key: key ? "set" : "MISSING (the lane would not exist)",
          }),
      tool_section: file.tool
        ? { enabled: file.tool.enabled, fields: file.tool.fields, budget: file.tool.budget }
        : "absent (judge tool not registered)",
      policies: file.policies.map((p) => `${p.name} on ${p.tool} (${p.mode})`),
    };
    const policy = policyFor(file.policies, tool);
    if (!policy) {
      out.policy = `none for tool ${JSON.stringify(tool)}: nothing would be judged`;
      print(out);
      return 0;
    }
    out.policy = policy.name;
    const args = (typeof fx.args === "object" && fx.args !== null ? fx.args : {}) as Record<
      string,
      unknown
    >;
    if (!policyApplies(policy, args)) {
      out.scope = `out (when: ${policy.when?.arg} = ${JSON.stringify(getPath(args, policy.when?.arg ?? "") ?? null)}, the policy judges ${JSON.stringify(policy.when?.matches)}): nothing would be judged`;
      print(out);
      return 0;
    }
    const prior = Array.isArray(fx.prior_inputs) ? fx.prior_inputs.map(String) : [];
    const ask = resolveThreadAsk(
      policy.ask,
      typeof fx.input === "string" ? fx.input : undefined,
      prior,
    );
    const checksOnly = !Object.keys(policy.questions).length;
    if (checksOnly) {
      out.provider = "none needed for this policy (checks only)";
      delete out.egress;
      delete out.key;
    }
    out.ask = checksOnly
      ? "none needed (checks only: no judge call)"
      : (ask ?? "ABSTAIN (skipped: no_ask; the marker did not match, or the input was empty)");
    const result = load(fx.result, "result");
    const rows = resolveRows(result, policy);
    if (rows?.length && !kindMatches(policy, result)) {
      const kind = getPath(result, policy.kind?.path ?? "");
      out.rows = `ABSTAIN (skipped: kind; the result declares ${JSON.stringify(kind ?? null)}, the policy judges "${policy.kind?.is}")`;
      print(out);
      return 0;
    }
    if (!rows) {
      out.rows = `ABSTAIN (skipped: no rows at ${policy.rows.join(" | ")})`;
      print(out);
      return 0;
    }
    // No ask and questions to ask: nothing is sent; checks below still decide what they can.
    const noAsk = ask === undefined && !checksOnly;
    const capped = Math.max(0, rows.length - policy.max_rows);
    const inCap = rows.slice(0, policy.max_rows);
    // The same rule as execution: a row with no resolvable field abstains unsent.
    const judged = liveRows(policy, inCap).map((i) => inCap[i] as Record<string, unknown>);
    const sends = !checksOnly && !noAsk;
    const chars = sends ? outboundChars(policy, ask ?? "", judged) : 0;
    out.rows = {
      resolved: rows.length,
      would_judge: judged.length,
      empty: inCap.length - judged.length,
      capped,
      batch: policy.batch ?? JUDGE_DEFAULTS.batch,
    };
    out.requests = checksOnly || noAsk ? 0 : Math.ceil(judged.length / policy.batch);
    out.outbound = {
      chars,
      reserve_usd: sends
        ? Number(estimateOutbound(provider, policy, ask ?? "", judged).toFixed(6))
        : 0,
      ...(chatModel ? {} : { price_per_mtok: price }),
    };
    out.threshold = policy.threshold ?? "none (shadow counts nothing)";
    // A policy written for several tiers names fields that a given tier lacks: informational.
    // No field matching at all is the failure mode (the judge would decide on nothing).
    const absent = policy.row_fields.filter((f) => inCap.every((r) => getPath(r, f) === undefined));
    if (absent.length === policy.row_fields.length)
      out.warning = "no row_field matches any row on this result: every row would abstain as empty";
    else if (absent.length) out.fields_absent = absent;
    if (!checksOnly && !noAsk)
      out.first_request = buildRequest(policy, ask ?? "", judged.slice(0, policy.batch));
    if (policy.derive || policy.checks) {
      const { deriveRow, runChecks } = await import("./judge-checks");
      out.checks = judged.map((r) => {
        const derived = deriveRow(r, policy.derive ?? {}, Date.now());
        return {
          ...(policy.derive ? { derived } : {}),
          ...(policy.checks
            ? { checks: runChecks(r, derived, policy.checks, Object.keys(policy.derive ?? {})) }
            : {}),
        };
      });
    }
    print(out);
    return 0;
  } catch (e) {
    console.error(scrubText(`judge test: ${e instanceof Error ? e.message : String(e)}`));
    return 1;
  }
}

/** `delta judge promote <name|path.json>`: print the `promoted` line for a recipe file, i.e. the
 * hash the operator pins in judge.json (`tool.recipes.promoted`). The file is parsed the way a
 * run would load it and the hash recomputed from its normalized definition, so what is pinned
 * is exactly what would run. Nothing is written. */
/** `delta judge replay <fixture.json>...`: score stored tool results with the daemon's own judge
 * lane and print one JSON line per fixture. Same policy, projection, redaction and batching as a
 * live lane; no agent, no run, nothing written. A fixture is what `judge test` reads:
 * `{tool, args?, input, prior_inputs?, result}`. For each: the scores by row index, and the rows
 * a `filter` at the policy's `reject` cut would have removed. This calls the classifier for real,
 * so it needs what the lane needs (a key and `DELTA_JUDGE_EGRESS=1`, or a chat provider). */
/** One line on stdout, written whole and synchronously. Not `console.log`: on Bun 1.3.13 it
 * drops the newline after a line of exactly 4,096 characters, which glues two results together
 * (seen once in about 3,400 replay lines, then reproduced). Not `process.stdout.write`: it is
 * cut short when the process exits while a slow reader still has the pipe full. */
export function stdoutLine(line: string): void {
  writeSync(1, `${line}\n`);
}

export async function cliJudgeReplay(
  argv: string[],
  lane: import("./judge").JudgeLane | undefined,
  out: (line: string) => void = stdoutLine,
): Promise<number> {
  const { policyApplies } = await import("./judge");
  if (!argv.length || argv.includes("--help")) {
    console.error("usage: delta judge replay <fixture.json> [more.json ...]");
    return 2;
  }
  if (!lane) {
    console.error(
      "judge replay: no judge lane (needs judge.json, and DELTA_JUDGE_KEY + DELTA_JUDGE_EGRESS=1 or a chat provider)",
    );
    return 1;
  }
  let failed = 0;
  for (const path of argv) {
    try {
      const fx = JSON.parse(readFileSync(resolve(path), "utf8")) as Record<string, unknown>;
      const tool = String(fx.tool ?? "");
      const args = (fx.args && typeof fx.args === "object" ? fx.args : {}) as Record<
        string,
        unknown
      >;
      const policy = lane.policies.find((p) => p.tool === tool && policyApplies(p, args));
      if (!policy) {
        out(JSON.stringify({ fixture: path, skipped: "no policy for this tool and these args" }));
        continue;
      }
      // Why requests failed, by class, HTTP status and the endpoint's error code: a replay has
      // no telemetry to carry it, and "the lane paused" without a cause cannot be acted on.
      // Counts only, no message text.
      const failures: Record<string, number> = {};
      const d = await lane.judge(
        policy,
        {
          result: typeof fx.result === "string" ? fx.result : JSON.stringify(fx.result),
          runInput: typeof fx.input === "string" ? fx.input : undefined,
          priorInputs: Array.isArray(fx.prior_inputs) ? fx.prior_inputs.map(String) : [],
          callId: path,
          deadlineMs: 120_000, // a replay has no turn waiting on it
        },
        (a) => {
          if (a.status !== "error") return;
          const key = [a["error.class"], a.http_status, a["error.code"]]
            .filter((x) => x !== undefined)
            .join(":");
          failures[key] = (failures[key] ?? 0) + 1;
        },
      );
      // `scores` is for the first thresholded (else first) question; the cut is its `reject`.
      const cut = Object.values(policy.reject ?? {})[0];
      out(
        JSON.stringify({
          fixture: path,
          policy: d.policy,
          ...(d.skipped ? { skipped: d.skipped } : {}),
          rows_in: d.rows_in,
          rows_judged: d.rows_judged,
          rows_abstained: d.rows_abstained,
          rows_capped: d.rows_capped,
          scores: d.scores,
          ...(cut !== undefined
            ? { reject: cut, removed: d.scores.filter(([, s]) => s < cut).map(([i]) => i) }
            : {}),
          calls: d.calls,
          ...(Object.keys(failures).length ? { failures } : {}),
          cost_usd: d.cost_usd,
          model: d.model,
        }),
      );
    } catch (e) {
      failed++;
      out(JSON.stringify({ fixture: path, error: e instanceof Error ? e.message : String(e) }));
    }
  }
  return failed ? 1 : 0;
}

export async function cliJudgePromote(argv: string[]): Promise<number> {
  const { parseRecipeFile, recipeHash, RECIPE_DIR, RECIPE_NAME } = await import("./judge-recipes");
  const arg = argv[0];
  if (!arg || argv.includes("--help")) {
    console.error("usage: delta judge promote <name | path/to/recipe.json>");
    return 2;
  }
  const path = arg.endsWith(".json") ? resolve(arg) : resolve(RECIPE_DIR, `${arg}.json`);
  const name = path.slice(path.lastIndexOf("/") + 1, -".json".length);
  if (!RECIPE_NAME.test(name)) {
    console.error(`judge promote: "${name}" is not a recipe name (${RECIPE_NAME.source})`);
    return 1;
  }
  try {
    const file = parseRecipeFile(readFileSync(path, "utf8"), name);
    const hash = recipeHash(file.definition);
    console.log(
      JSON.stringify(
        {
          recipe: name,
          purpose: file.purpose,
          author_run: file.provenance.author_run,
          hash,
          pin: { tool: { recipes: { promoted: { [name]: hash } } } },
        },
        null,
        2,
      ),
    );
    return 0;
  } catch (e) {
    console.error(`judge promote: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}
