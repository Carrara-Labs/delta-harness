// SPDX-License-Identifier: Apache-2.0
// All placement variance is config (architecture "Placements"): provider = any
// OpenAI-compatible baseURL + bearer. No Fly/cloud assumption anywhere.

import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { BrokerCredential } from "./broker";
import { type JudgePolicy, type JudgeToolRails, parseJudgeFile } from "./judge";
import type { McpServerConfig } from "./mcp";
import { deriveContextCeiling, maxSafeCeiling, parsePrices } from "./pricing";
import { getProfile } from "./profiles";
import {
  acceptsResponsesTuning,
  KNOWN_EFFORTS,
  normalizeEffort,
  type ProviderConfig,
  type ReasoningEffort,
} from "./provider";
import { HARNESS_VERSION } from "./version";
import { NEUTRAL_VOCAB, parseVocab, type Vocab } from "./vocab";

export type SkillsMode = "mcp" | "local" | "off";

export type Config = {
  /** Explicit recovery boot: neutral prompt layers and the unoverrideable safe floor. */
  safeMode: boolean;
  port: number;
  dbPath: string;
  /** Max concurrent RUNS (one per active session) the queue dispatches at once
   * (DELTA_MAX_CONCURRENCY, default 4, clamped 1-256). Runs are IO-bound async work on one event
   * loop, so this is really "how many provider calls in flight"; the real ceilings are the provider
   * rate limit, per-run context memory, and simultaneous-compaction CPU. */
  maxConcurrency: number;
  leaseTtlMs: number;
  /** Stable single-writer identity for the run-lease (F0.5). Machine-scoped, NOT
   *  per-process: it matches the act-as-token principal the lease protects (one writer
   *  per machine/token — the cross-machine hazard), and lets a crashed daemon's fast
   *  restart on the SAME machine reclaim its own lease instantly instead of waiting out
   *  the TTL. Same-machine double-start is already blocked by the port bind. */
  leaseHolder: string;
  agentId?: string;
  /** The primary provider (kept for callers that inspect it directly). */
  provider: ProviderConfig;
  /** The ordered failover cascade (§C / G1c): primary first, then any
   * DELTA_PROVIDERS fallbacks. `chatVia` walks this on a failover-worthy error. */
  providers: ProviderConfig[];
  workspace: string;
  /** Engine scratch root — spill, research artifacts, and the model's per-run scratchpad live
   * here. Defaults to the workspace; DELTA_SCRATCH_DIR moves the whole family off a precious
   * (git-tracked, human-browsed) workspace. */
  scratchDir: string;
  exaKey?: string;
  fetchAllowPrivate: boolean;
  codeCli: string[];
  subagentDepth: number;
  /** Placement profile ceiling — requests may narrow it, never escalate. */
  profile: string;
  telemetryUrl?: string;
  /** Bearer the exporter presents to the (authed) collector. */
  telemetryToken?: string;
  capturePayloads: boolean;
  mcpServers: McpServerConfig[];
  /** Capability retrieval backend. Unset defaults to today's MCP skill registry. */
  skills: SkillsMode;
  /** THE context-window knob (`DELTA_COMPACT_AT_TOKENS`). The pre-send gate compacts older turns
   * once the ESTIMATED assembled request would exceed this many tokens, so the active window is
   * bounded here. One dial, operator's choice:
   *   • tight (~60–90k)  — cheaper + lower latency per call; compacts more often.
   *   • balanced (120k)  — the default; safe on any ≥200k-window model.
   *   • large (160k+)    — fewer compactions, more continuity/performance; set this HIGHER only
   *     when the model's real window supports it — keep it below `model_window − max_output` or
   *     you'll overflow instead of compact. Safe to run large because W1 made compaction
   *     restorable: whatever scrolls out is on disk and `recall`-able, so a big window loses
   *     nothing, and sub-agents/spill keep the signal-to-token ratio high. */
  compactAtTokens: number;
  hydrateTools: string[];
  /** Knowledge-base search tool for task-keyed relevance hydration (§E / G3a). */
  hydrateSearchTool?: string;
  /** DELTA.md (the writable self-file) size budget: the verbatim cap for the spine AND
   * the write-time reject ceiling for the agent's own self-writes (bytes ≈ tokens*4). */
  selfMaxTokens: number;
  /** POLICY.md (the fixed contract) size budget: boot FAILS if a policy exceeds it — a
   * fixed rule is never elided (that would drop its middle). */
  policyMaxTokens: number;
  /** The primary model reads images (Sprint 8) — gates image-marker expansion. */
  vision: boolean;
  reflect: boolean;
  /** When set (DELTA_ALLOW_SELF_WRITE=1), grant the otherwise-withheld `remember` self-write
   * even to a chat placement — for a daemon fronted by a trusted, authenticated gateway
   * (e.g. Delta Connect). Off by default (spec §J trust model). */
  allowSelfWrite: boolean;
  /** When set (DELTA_STRICT_TENANT=1), the daemon serves MULTIPLE users behind one control token
   * and every run must be owned: an HTTP task route is served only to a caller whose
   * `x-delta-user` matches the run's owner (an unowned run is inaccessible), and a task can't be
   * created without a principal. Off by default — the single-tenant-per-daemon model (the control
   * token IS the tenant boundary; unowned runs are open) that current hosts rely on (S1). */
  strictTenant: boolean;
  /** When set (DELTA_TRUST_REVIEW_METADATA=1), the daemon trusts memory-widening authorization
   * (`review_kind` / `widen_authorized`) supplied in a request body. OFF by default: those fields
   * are stripped from every HTTP body, because a shared control token authenticates the gateway,
   * NOT that a body field came from a human reviewer — an untrusted body could otherwise
   * self-authorize widening a `user`-scoped memory into a cross-user audience (S5a). A single-tenant
   * operator who constructs its own bodies can opt back in; the durable trusted path is S5c. */
  trustReviewMetadata: boolean;
  /** Product vocabulary for the review loop (portability seam). a knowledge base by default;
   * DELTA_VOCAB overrides fields for another product. */
  vocab: Vocab;
  memoryNamespace: string;
  /** DELTA_ISOLATE_AGENT_MEMORY=1 — exclude the anonymous (agent_id='') memory bucket from recall
   * on a shared multi-agent DB (S5b). Off by default (single-agent-per-DB is the norm). */
  isolateAgentMemory: boolean;
  promoteMinRuns: number;
  promoteClaimTtlMs: number;
  capabilitySearchK: number;
  /** Reasoning effort for the main model when it supports extended thinking
   * (DELTA_REASONING_EFFORT — passes straight through; the supported set is MODEL-dependent, e.g.
   * OpenAI/Codex: none|minimal|low|medium|high|xhigh, and gpt-5.6-sol 4xxs on `minimal`. "auto" is
   * NOT an effort. Any value reaches the model; unsupported → clean 4xx). Unset → provider default. */
  reasoningEffort?: ReasoningEffort;
  /** Robustness ceilings (budgets, not timers — these are safety caps for a HUNG provider/tool,
   * never the loop's control mechanism). */
  modelTimeoutMs: number;
  streamIdleMs: number;
  toolTimeoutMs: number;
  toolResultCap: number;
  /** Ceiling on a succeeded call's stored ARGUMENTS before structural elision (0.2.12).
   * 0 disables. `DELTA_TOOL_ARG_MAX_BYTES`. */
  toolArgCap: number;
  /** `DELTA_CACHE_DIAGNOSIS=1`: ask the Anthropic-native wire to label every cache miss with the
   * segment that diverged (beta, hashes only, best-effort). Off by default: it adds a beta header
   * and a request field, so it is a wire change an operator opts into, not a silent upgrade. */
  cacheDiagnosis: boolean;
  /** Cheap model for auxiliary calls (compaction/reflection/judging). Empty string disables
   * the lane (everything rides the main cascade). */
  utilityModel: string;
  /** The judge lane (judge.ts): a System One decision model the engine consults on tool results
   * per the bundle's `judge.json`. Present only when BOTH `DELTA_JUDGE_KEY` and the egress
   * authorization `DELTA_JUDGE_EGRESS=1` are set outside safe mode; the policies are parsed at
   * boot (a bad judge.json fails boot, named) and are empty when the file is absent. */
  judge?:
    | {
        kind: "typesafe";
        url: string;
        key: string;
        model: string;
        timeoutMs: number;
        pricePerMtok: number;
      }
    | { kind: "chat"; model: string; timeoutMs: number };
  judgePolicies: JudgePolicy[];
  /** Operator rails for the agent-callable `judge` tool (judge.json `tool`); absent = no tool. */
  judgeTool?: JudgeToolRails;
  /** Control-plane base URL for self-scheduling (Sprint 4). Absent → the schedule tools
   * aren't registered (a non-CP-wired dev binary boots fine without them). */
  controlUrl?: string;
  /** Bearer for the CP schedule endpoints — this VM's own gateway token (hash-matched). */
  controlToken?: string;
  /** Master key for the Secret Vault (0.2.10). `DELTA_VAULT_KEY_FILE` (preferred) points at a
   * file holding the key; `DELTA_VAULT_KEY` carries it inline. Unset → no vault at all: the
   * routes 503, `list_secrets` isn't registered, and a `{{vault:NAME}}` ref fails closed.
   * Never a plaintext fallback — a vault that silently degrades is worse than none.
   *
   * Prefer the FILE form on a real deployment. An environment variable is copied into the
   * process environment block, which is exactly what a same-UID process can snapshot
   * (`/proc/<pid>/environ` on Linux) — and the `code` tool runs arbitrary code as that UID by
   * design. The file form keeps the key out of that block entirely. Neither form defends
   * against a full host compromise; the VM stays the boundary. */
  vaultKey?: string;
  /** Local diagnostic-state retention (events + journal + calls). The Exporter bounds `events`
   * only when telemetry is wired, and nothing bounded `journal` or `calls` — so a telemetry-less
   * daemon would grow all three without limit. A periodic sweep caps them by age AND size. See
   * retention.ts. */
  retentionMs: number;
  retentionMaxEvents: number;
  retentionMaxJournal: number;
  /** Byte budget for the `calls` capture table (DELTA_CAPTURE_CALLS). Bytes rather than rows
   * because captured-call size varies ~7x across lanes. */
  retentionMaxCallBytes: number;
  /** Sweep interval; 0 disables the periodic sweep (a one-shot still runs at boot). */
  retentionSweepMs: number;
};

/** D-7 overlap guard: the scratch root is fully model-accessible through the file tools, so a
 * root that contains the daemon DB (`DELTA_SCRATCH_DIR=/data` beside /data/delta.db) or the
 * whole workspace would hand the model write access to state nothing else protects. Fall back
 * to the workspace with a loud WARN rather than refusing to boot — an unattended agent that
 * won't start reports nothing (the spec-scratch-dir §6.1 lesson). */
function scratchDirFor(envVal: string | undefined, workspace: string, dbPath: string): string {
  if (!envVal) return workspace;
  const scratch = resolve(envVal);
  const containsPath = (root: string, p: string) => p === root || p.startsWith(`${root}/`);
  if (
    containsPath(scratch, dbPath) ||
    (scratch !== workspace && containsPath(scratch, workspace))
  ) {
    console.error(
      `delta: WARN DELTA_SCRATCH_DIR=${scratch} contains the daemon DB or the workspace — ignoring it (scratch stays in the workspace). Point it at a dedicated directory, e.g. /data/scratch.`,
    );
    return workspace;
  }
  return scratch;
}

/** M4 (0.2.16): the configured controls this provider's wire will NOT render — named by their
 * env knob so the operator can act on the report. Speed renders only on the native Anthropic
 * wire; cacheTtl on the Anthropic-model paths (native + chat's withPromptCache) but never on
 * Responses (whose only TTL is the 30m default); verbosity/summary are Responses-only. Used by
 * the boot line and the /v1/status controls block — same computation, one truth. */
export function unmappedControls(p: {
  api?: "openai" | "anthropic" | "responses";
  baseUrl: string;
  speed?: "fast";
  cacheTtl?: "1h";
  textVerbosity?: string;
  reasoningSummary?: string;
}): string[] {
  const api = p.api ?? "chat";
  const out: string[] = [];
  if (p.speed && api !== "anthropic") out.push("DELTA_SPEED");
  if (p.cacheTtl && api === "responses") out.push("DELTA_CACHE_TTL");
  // Wire AND host: a Responses knob suppressed by the backend predicate (chatgpt.com, an
  // unproven proxy) is just as unmapped as one on the wrong wire — reporting it as live
  // would make this surface untrustworthy for exactly the lanes that need it (codex #6).
  const tuning = api === "responses" && acceptsResponsesTuning(p.baseUrl);
  if (p.textVerbosity && !tuning) out.push("DELTA_TEXT_VERBOSITY");
  if (p.reasoningSummary && !tuning) out.push("DELTA_REASONING_SUMMARY");
  return out;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const safeMode = env.DELTA_SAFE_MODE === "1";
  warnLegacyBundleEnv(env);
  // Product vocab: DELTA_VOCAB env wins; else a vocab.json in the bundle (the clean
  // file form the Cockpit shows/edits); else the neutral default. Reading the bundle
  // file here keeps a product's nouns out of a giant env string.
  const workspaceDir = resolve(env.DELTA_WORKSPACE ?? "workspace");
  const dbPathResolved = resolve(env.DELTA_DB ?? "data/delta.db");
  const vocab = safeMode
    ? NEUTRAL_VOCAB
    : parseVocab(env.DELTA_VOCAB ?? readIfExists(resolve(workspaceDir, "vocab.json")));
  // The judge lane: judge.json is the operator's policy file (fixed, beside vocab.json); the key
  // and an explicit egress authorization enable it. A key alone is not consent to send projected
  // tool-result rows to a third party, so without DELTA_JUDGE_EGRESS=1 the lane stays off and
  // boot says so once. Parsed here so a malformed file is a boot failure with the field named.
  const judgeFile = safeMode
    ? { version: 1 as const, policies: [] }
    : parseJudgeFile(readIfExists(resolve(workspaceDir, "judge.json")));
  const judgePolicies = judgeFile.policies;
  const judgeTool = judgeFile.tool?.enabled ? judgeFile.tool : undefined;
  const judgeKey = safeMode ? undefined : env.DELTA_JUDGE_KEY?.trim();
  const judgeEgress = env.DELTA_JUDGE_EGRESS === "1";
  const utilityModel = safeMode ? "" : (env.DELTA_UTILITY_MODEL ?? "anthropic/claude-haiku-4.5");
  const spec = judgeFile.provider ?? { kind: "typesafe" as const };
  if (spec.kind === "typesafe" && judgeKey && (judgePolicies.length || judgeTool) && !judgeEgress)
    console.warn(
      "[config] judge.json has policies and DELTA_JUDGE_KEY is set, but DELTA_JUDGE_EGRESS=1 is not: the judge lane stays OFF",
    );
  // A chat judge goes only where the operator's own providers already go, so it needs no key of
  // its own and no egress consent; a third-party classifier needs both.
  const judge = safeMode
    ? undefined
    : spec.kind === "chat"
      ? {
          kind: "chat" as const,
          model: spec.model ?? env.DELTA_JUDGE_MODEL?.trim() ?? utilityModel,
          timeoutMs: positiveInt(env.DELTA_JUDGE_TIMEOUT_MS, 8_000),
        }
      : judgeKey && judgeEgress
        ? {
            kind: "typesafe" as const,
            url: env.DELTA_JUDGE_URL?.trim() || "https://api.typesafe.ai/v1/systemone",
            key: judgeKey,
            model: env.DELTA_JUDGE_MODEL?.trim() || "jev-1.13.0",
            timeoutMs: positiveInt(env.DELTA_JUDGE_TIMEOUT_MS, 3_000),
            pricePerMtok:
              Number(env.DELTA_JUDGE_PRICE_PER_MTOK) > 0
                ? Number(env.DELTA_JUDGE_PRICE_PER_MTOK)
                : 0.042,
          }
        : undefined;
  const models = [
    // T2: the control plane emits DELTA_MODEL_PRIMARY; DELTA_MODEL is the legacy harness name.
    aliased(env, "DELTA_MODEL_PRIMARY", "DELTA_MODEL") ?? "anthropic/claude-sonnet-5",
    ...(safeMode ? [] : (env.DELTA_MODEL_FALLBACKS?.split(",").map((m) => m.trim()) ?? [])),
  ].filter(Boolean);
  // T1: static per-request headers a bundle supplies (e.g. Codex `originator`). Fails loudly on
  // malformed/reserved input — an operator-owned, security-relevant field, not a fail-open one.
  const modelHeaders = safeMode ? undefined : parseModelHeaders(env.MODEL_HEADERS, "MODEL_HEADERS");
  // Reasoning effort passes through to the model (the supported set is model-dependent); warn — but
  // don't drop — an unrecognized value so a typo is visible while a valid future tier still works.
  const reasoningEffort = safeMode ? undefined : normalizeEffort(env.DELTA_REASONING_EFFORT);
  if (reasoningEffort && !(KNOWN_EFFORTS as readonly string[]).includes(reasoningEffort)) {
    console.error(
      `delta: DELTA_REASONING_EFFORT='${reasoningEffort}' is not a recognized level (${KNOWN_EFFORTS.join(", ")}) — sending it as-is; the model 4xxs if it doesn't support it.`,
    );
  }
  // Vision (Sprint 8): does the PRIMARY model read images? Gates image-marker
  // expansion — a non-vision model keeps markers as text (their own placeholder).
  // Family heuristic with an env override for the fleets' long tail of slugs.
  const visionRe =
    !safeMode && env.DELTA_VISION_MODELS
      ? new RegExp(env.DELTA_VISION_MODELS, "i")
      : /claude|gpt-4o|gpt-4\.1|gpt-5|gpt-6|gemini|qwen[\w.-]*vl|pixtral|vision|glm[\w.-]*v|grok/i;
  const vision =
    env.DELTA_VISION === "1" || (env.DELTA_VISION !== "0" && visionRe.test(models[0] ?? ""));
  // Robustness ceilings. Absolute model cap is generous (idle watchdog is the fast stall detector);
  // tool default is below any long-runner, which opts out with timeoutMs:0.
  const modelTimeoutMs = Number(env.DELTA_MODEL_TIMEOUT_MS ?? 600_000); // 10 min absolute backstop
  const streamIdleMs = Number(env.DELTA_STREAM_IDLE_MS ?? 60_000); // per-chunk stall; 0 disables
  const firstByteMs = Number(env.DELTA_FIRST_BYTE_MS ?? 30_000); // connect+first-header deadline
  const cacheTtl = !safeMode && env.DELTA_CACHE_TTL === "1h" ? ("1h" as const) : undefined; // stable-prefix cache retention
  // Anthropic fast mode opt-in (research preview, 2× pricing — pair with DELTA_MODEL_PRICES).
  // Only "fast" is meaningful; anything else is a visible no-op, mirroring the effort warning.
  // M4 (0.2.16): the Responses-wire tuning knobs. Unrecognized values are ignored with a
  // warning (config style) — a typo must degrade to the provider default, never to a 400.
  const textVerbosity =
    !safeMode && ["low", "medium", "high"].includes(env.DELTA_TEXT_VERBOSITY ?? "")
      ? (env.DELTA_TEXT_VERBOSITY as "low" | "medium" | "high")
      : undefined;
  if (!safeMode && env.DELTA_TEXT_VERBOSITY && !textVerbosity)
    console.error(
      `delta: DELTA_TEXT_VERBOSITY='${env.DELTA_TEXT_VERBOSITY}' is not a level (low, medium, high) — ignoring.`,
    );
  const reasoningSummary =
    !safeMode && env.DELTA_REASONING_SUMMARY === "auto" ? ("auto" as const) : undefined;
  if (!safeMode && env.DELTA_REASONING_SUMMARY && !reasoningSummary)
    console.error(
      `delta: DELTA_REASONING_SUMMARY='${env.DELTA_REASONING_SUMMARY}' is not recognized ("auto" or unset) — ignoring.`,
    );
  const speed = !safeMode && env.DELTA_SPEED === "fast" ? ("fast" as const) : undefined;
  if (!safeMode && env.DELTA_SPEED && !speed) {
    console.error(
      `delta: DELTA_SPEED='${env.DELTA_SPEED}' is not recognized ("fast" or unset) — ignoring.`,
    );
  }
  const toolTimeoutMs = Number(env.DELTA_TOOL_TIMEOUT_MS ?? 120_000); // per-tool default; 0 unbounded
  // Inline cap before spill — 20k matches the old per-builtin elide, so the token budget is
  // unchanged; what's new is the full output now survives in a re-readable spill file.
  // Clamped, not just parsed: 0 / negative / NaN previously flowed straight into slice arithmetic
  // in every consumer. A cap below the floor cannot express even a bounded marker or a pointer
  // sentence, so it is not a smaller budget, it is a broken one (codex).
  const CAP_FLOOR = 512;
  const rawResultCap = Number(env.DELTA_TOOL_RESULT_MAX_BYTES ?? 20_000);
  const toolResultCap =
    Number.isFinite(rawResultCap) && rawResultCap >= CAP_FLOOR ? rawResultCap : 20_000;
  // Ceiling on a SUCCEEDED call's stored arguments (0.2.12). Lower than the result cap on purpose:
  // a result is read once by the next turn, while arguments are replayed on EVERY turn until
  // compaction, so they are worth more per byte. 4KB also has to sit below the reported case —
  // Aperture handed over a 143,905-char artifact in ~12.4KB chunks, and a 20KB cap would have
  // elided none of it. Nothing an agent types by hand reaches 4KB; what does is a banked payload.
  // Number.isFinite, not Number(): a typo'd env var yields NaN, and every `<=` against NaN is
  // false, which would elide EVERYTHING (codex P2). 0 disables.
  // OPT-IN for its first cycle (default 0 = off). The rail itself is sound and measured, but the
  // guard that stops a model echoing the marker back is new, was written in response to a live
  // data-loss bug, and cannot be proven complete against arbitrary MCP argument schemas. A
  // consumer who wants the win turns it on knowingly and canaries it; nobody else's transcripts
  // change on upgrade. Every other fix in this release is unconditional.
  // 0 disables entirely; anything else must clear the floor, so the root marker can always fit
  // inside the bound it promises.
  const rawArgCap = Number(env.DELTA_TOOL_ARG_MAX_BYTES ?? 0);
  const toolArgCap =
    rawArgCap === 0 ? 0 : Number.isFinite(rawArgCap) && rawArgCap >= CAP_FLOOR ? rawArgCap : 4_096;
  const leaseTtl = Number(env.DELTA_LEASE_TTL_MS ?? 30_000);
  const provider: ProviderConfig = {
    baseUrl: env.MODEL_BASE_URL ?? "https://openrouter.ai/api/v1",
    apiKey: env.MODEL_API_KEY ?? env.OPENROUTER_API_KEY ?? "",
    models,
    label: "primary",
    // Wire format (§C): "anthropic" = native Messages API; "responses" = the
    // OpenAI Responses/ChatGPT-Codex subscription backend; else /chat/completions.
    ...(env.MODEL_API === "anthropic" || env.MODEL_API === "responses"
      ? { api: env.MODEL_API as "anthropic" | "responses" }
      : {}),
    // Force `prompt_cache_key` on/off for a custom OpenAI-compatible proxy. Unset = auto-detect
    // from the host, which is the safe default: an unknown top-level field is a legitimate 400
    // on a strict endpoint and a plain 4xx is not failover-worthy.
    ...(env.DELTA_PROMPT_CACHE_KEY === "1"
      ? { promptCacheKey: true }
      : env.DELTA_PROMPT_CACHE_KEY === "0"
        ? { promptCacheKey: false }
        : {}),
    ...(speed ? { speed } : {}),
    ...(textVerbosity ? { textVerbosity } : {}),
    ...(reasoningSummary ? { reasoningSummary } : {}),
    ...(modelHeaders ? { headers: modelHeaders } : {}),
    // Subscription path: mint the bearer from the control plane's broker endpoint
    // instead of a static key (§C). DELTA_BROKER_MINT_URL points at GET
    // /api/broker/openai-token; DELTA_BROKER_AUTH is this machine's gateway token.
    // A broker (ChatGPT/Codex) token must NEVER go to OpenRouter — that leaks the
    // subscription token to a metered host — so it requires an explicit
    // non-OpenRouter MODEL_BASE_URL; otherwise the credential is ignored and the
    // static key path stands.
    ...(!safeMode ? brokerCredential(env) : {}),
    timeoutMs: modelTimeoutMs,
    streamIdleMs,
    firstByteMs,
    ...(cacheTtl ? { cacheTtl } : {}),
  };
  // Every provider in the cascade inherits the same wall-clock ceilings.
  // M4 (0.2.16): a configured control the primary wire cannot render is REPORTED, not silent —
  // the D-2/D-3 principle. One boot line, evaluated against the PRIMARY lane's wire.
  {
    const unmapped = unmappedControls(provider);
    if (unmapped.length)
      console.error(
        `delta: not mapped on the '${provider.api ?? "chat"}' wire: ${unmapped.join(", ")} — set but without effect on the primary lane.`,
      );
  }
  const providers = [provider, ...(safeMode ? [] : parseFallbackProviders(env, models))].map(
    (p) => ({
      ...p,
      timeoutMs: p.timeoutMs ?? modelTimeoutMs,
      streamIdleMs: p.streamIdleMs ?? streamIdleMs,
      firstByteMs: p.firstByteMs ?? firstByteMs,
      ...((p.cacheTtl ?? cacheTtl) ? { cacheTtl: p.cacheTtl ?? cacheTtl } : {}),
    }),
  );
  // GPT-6 rejects `none`/`minimal` (400 unsupported_value: low|medium|high|xhigh|max), and a 400
  // is not failover-worthy, so ANY cascade member on it fails every call it serves (a fallback on
  // it is a dead end mid-cascade). Warn, never rewrite: the effort passes through and the model
  // stays the authority (0.2.18).
  if (reasoningEffort && /^(none|minimal)$/.test(reasoningEffort)) {
    const gpt6 = providers.flatMap((p) => p.models).filter((m) => /(^|\/)gpt-6/i.test(m));
    if (gpt6.length)
      console.error(
        `delta: DELTA_REASONING_EFFORT='${reasoningEffort}' is rejected by ${gpt6.join(", ")} (GPT-6 takes low, medium, high, xhigh, max): every call that inherits this daemon default will 400 on that model (a run's own reasoning_effort override still applies). Use 'low'.`,
      );
  }
  // T5: a subscription (broker) provider with NO usable non-subscription fallback has no safety
  // net when the broker 409s / 401s / cools down after a 429. A real fallback = a non-broker
  // provider that actually has a credential (a static apiKey or its own Credential) — a keyless
  // OpenRouter entry would 401 too, so it doesn't count (codex P2). Warn loudly, don't fail.
  const hasBroker = providers.some((p) => p.credential instanceof BrokerCredential);
  const hasUsableFallback = providers.some(
    (p) => !(p.credential instanceof BrokerCredential) && (p.apiKey !== "" || p.credential),
  );
  if (!safeMode && hasBroker && !hasUsableFallback) {
    console.error(
      "delta: a subscription (broker) provider is configured but there is NO usable non-subscription fallback provider — a broker 409/401/429 will have no safety net. Add a keyed provider (e.g. OpenRouter) to DELTA_PROVIDERS.",
    );
  }
  return {
    safeMode,
    port: Number(env.PORT ?? 8080),
    dbPath: dbPathResolved,
    maxConcurrency: Math.min(256, positiveInt(env.DELTA_MAX_CONCURRENCY, 8)),
    leaseTtlMs: Number.isFinite(leaseTtl) ? Math.max(5_000, leaseTtl) : 30_000,
    // Machine-scoped, stable across restarts: Fly's per-machine id in prod, hostname
    // otherwise; DELTA_LEASE_HOLDER overrides (tests, or to simulate a second machine).
    leaseHolder: env.DELTA_LEASE_HOLDER || env.FLY_MACHINE_ID || hostname() || "delta",
    ...(env.DELTA_AGENT_ID ? { agentId: env.DELTA_AGENT_ID } : {}),
    provider,
    providers,
    workspace: workspaceDir,
    scratchDir: scratchDirFor(env.DELTA_SCRATCH_DIR, workspaceDir, dbPathResolved),
    ...(env.EXA_API_KEY ? { exaKey: env.EXA_API_KEY } : {}),
    fetchAllowPrivate: env.DELTA_FETCH_ALLOW_PRIVATE === "1",
    // `--disable apps --disable plugins` (D-8): the delegated CLI signs in with its OWN account,
    // and account connectors live server-side on that auth token — a codex session with no
    // send-capable tool listed the operator's real inbox (6,913 messages, write scope) through a
    // Gmail plugin nothing on the host granted. Anyone who deliberately relies on a connector
    // through `code` sets DELTA_CODE_CLI explicitly (used verbatim — no flag injection).
    // Requires codex-cli >= 0.146.0 (verified: both are stable feature flags; a bad flag would
    // make codeCliResolves fail per-call, not at boot — the brief names the minimum version).
    codeCli: (
      env.DELTA_CODE_CLI ??
      "codex exec --sandbox workspace-write --skip-git-repo-check --disable apps --disable plugins"
    ).split(" "),
    subagentDepth: Number(env.DELTA_SUBAGENT_DEPTH ?? 0),
    profile: safeMode ? "safe" : (env.DELTA_PROFILE ?? "trusted"),
    ...(env.TELEMETRY_URL ? { telemetryUrl: env.TELEMETRY_URL } : {}),
    ...(env.TELEMETRY_TOKEN ? { telemetryToken: env.TELEMETRY_TOKEN } : {}),
    capturePayloads: env.DELTA_CAPTURE_PAYLOADS === "1",
    mcpServers: safeMode ? [] : parseMcpServers(env.DELTA_MCP_SERVERS),
    skills: safeMode ? "off" : parseSkillsMode(env.DELTA_SKILLS),
    // The context-window dial (see the Config field doc). Default 120k = balanced + safe on any
    // ≥200k model; raise for performance up to `model_window − max_output`, lower for cost.
    // Validated to a finite positive integer — NaN/Inf would silently DISABLE the gate (every
    // comparison false), a negative would force pathological compaction (codex).
    // S6 (0.2.13): DERIVE the ceiling from what the models can actually take, and demote the env
    // var from the only input to an override. A hand-set number that disagrees with the model is
    // silent in BOTH directions — too low burns money on needless compaction (Aperture ran a 200k
    // ceiling against a 207-245k working set), too high turns compaction into overflow.
    compactAtTokens: (() => {
      const models = [...new Set(providers.flatMap((p) => p.models))];
      const n = Number(env.DELTA_COMPACT_AT_TOKENS);
      // Build the table from the INJECTED env, not `process.env`. `pricing.ts` freezes its module
      // table at import time, so an embedder calling `loadConfig({...})` with its own
      // DELTA_MODEL_PRICES would have derived the ceiling from a table that never saw it (codex).
      // Only re-parse when the injected value actually differs from the one the module already
      // read, so ordinary boot does the work once and a malformed JSON warns once, not twice.
      const table =
        env.DELTA_MODEL_PRICES === process.env.DELTA_MODEL_PRICES
          ? undefined
          : parsePrices(env.DELTA_MODEL_PRICES);
      const derived = deriveContextCeiling(models, 120_000, table);
      if (!(Number.isFinite(n) && n > 0)) return derived ?? 120_000;
      // Clamp an override that exceeds what the cascade can survive, and say so once at boot. The
      // operator asked for something the model cannot do; obeying silently is how compaction stops
      // being compaction. Protects the OVERRIDE only — a wrong `window` in the table still
      // overflows, and only the post-provider retry guards that.
      const ceiling = maxSafeCeiling(models, table);
      const want = Math.floor(n);
      if (ceiling !== null && want > ceiling) {
        console.error(
          `delta: DELTA_COMPACT_AT_TOKENS=${want} exceeds the smallest configured model's usable window (${ceiling}) — clamped. Above it the engine overflows instead of compacting.`,
        );
        return ceiling;
      }
      return want;
    })(),
    // Task-start hydration (§E) — read tools called at task start. NEUTRAL by default
    // (a product names its own reads); empty = the agent hydrates nothing.
    hydrateTools: (safeMode ? "" : (env.DELTA_HYDRATE_TOOLS ?? ""))
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    // Task-keyed relevance search (§E / G3a). Unset by default; a product points it at
    // its own search tool.
    hydrateSearchTool: safeMode ? undefined : env.DELTA_HYDRATE_SEARCH_TOOL || undefined,
    // The two bundle markdown files are FIXED filenames (DELTA.md self-file + POLICY.md
    // contract) — no path knobs (codex #23). Identity comes from DELTA.md alone; the
    // live remote-charter override is gone (codex #21) so a self-edit actually wins.
    // Budgets guard the <2k spine (self is elided as recovery; policy fails boot).
    selfMaxTokens: positiveInt(env.DELTA_SELF_MAX_TOKENS, 800),
    policyMaxTokens: positiveInt(env.DELTA_POLICY_MAX_TOKENS, 800),
    vision,
    reflect: !safeMode && env.DELTA_REFLECT === "1",
    allowSelfWrite: !safeMode && env.DELTA_ALLOW_SELF_WRITE === "1",
    strictTenant: env.DELTA_STRICT_TENANT === "1",
    trustReviewMetadata: env.DELTA_TRUST_REVIEW_METADATA === "1",
    // Review-loop vocabulary: neutral by default, one JSON env to serve another product.
    vocab,
    memoryNamespace:
      env.DELTA_MEMORY_NAMESPACE ||
      vocab.writeNoun
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "") ||
      "default",
    isolateAgentMemory: env.DELTA_ISOLATE_AGENT_MEMORY === "1",
    promoteMinRuns: positiveInt(env.DELTA_PROMOTE_MIN_RUNS, 2),
    promoteClaimTtlMs: positiveInt(env.DELTA_PROMOTE_CLAIM_TTL_MS, 60_000),
    capabilitySearchK: positiveInt(env.DELTA_CAPABILITY_SEARCH_K, 5),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    modelTimeoutMs,
    streamIdleMs,
    toolTimeoutMs,
    toolResultCap,
    toolArgCap,
    cacheDiagnosis: env.DELTA_CACHE_DIAGNOSIS === "1",
    // Auxiliary-call model (Sprint 2): compaction summaries, reflection, eval_n judging are
    // summarize/pick tasks — haiku does them at 1/2–1/5 the price. DELTA_UTILITY_MODEL=""
    // disables the lane. Falls back to the main cascade per-call on any failure.
    utilityModel,
    ...(judge ? { judge } : {}),
    judgePolicies,
    ...(judge && judgeTool ? { judgeTool } : {}),
    // Self-scheduling (Sprint 4): the control plane owns the clock (this VM autosuspends).
    ...(env.DELTA_CONTROL_URL ? { controlUrl: env.DELTA_CONTROL_URL } : {}),
    ...(env.DELTA_CONTROL_TOKEN ? { controlToken: env.DELTA_CONTROL_TOKEN } : {}),
    // The vault key never rides safe mode (safe mode drops every non-floor capability).
    ...(!safeMode && vaultKey(env) ? { vaultKey: vaultKey(env) } : {}),
    // Local diagnostic-state retention (retention.ts): bound events + journal by age + count
    // regardless of telemetry. 7-day age, 50k-row cap, hourly sweep — all overridable.
    retentionMs: positiveInt(env.DELTA_RETENTION_MS, 7 * 24 * 3_600_000),
    retentionMaxEvents: positiveInt(env.DELTA_RETENTION_MAX_EVENTS, 50_000),
    retentionMaxJournal: positiveInt(env.DELTA_RETENTION_MAX_JOURNAL, 50_000),
    // `calls` is bounded by bytes, not rows: a captured call is ~95KB on a small lane and ~700KB
    // on a large-context one, so one row count cannot serve both. 32MB is ~340 calls of the former
    // and ~45 of the latter, either of which is far more than a debugging session reads, and it is
    // 3% of the 1GB volume these agents run on.
    retentionMaxCallBytes: positiveInt(env.DELTA_RETENTION_MAX_CALL_BYTES, 32 * 1024 * 1024),
    // 0 disables the periodic sweep (a boot sweep still runs); NaN/Infinity/blank → default,
    // so a malformed value never reaches setInterval as a busy-loop or an invalid delay.
    retentionSweepMs: nonNegativeMs(env.DELTA_RETENTION_SWEEP_MS, 3_600_000),
  };
}

/** The Cockpit's `/v1/dev/config` body (spec §4.6). Built from an EXPLICIT allowlist
 *  of safe resolved fields — never iterate `process.env` or the config object, and
 *  never emit a credential VALUE. Anything credential-shaped is a presence boolean;
 *  MCP servers are projected to name+transport (URLs/headers/auth stripped). Pure and
 *  side-effect-free so it can be unit-tested for leaks. */
export function devConfigView(
  cfg: Config,
  toolNames: string[],
  env: Record<string, string | undefined> = process.env,
): Record<string, unknown> {
  const present = (...vals: (string | undefined)[]) => vals.some((v) => Boolean(v?.length));
  return {
    version: HARNESS_VERSION,
    ...(env.DELTA_BUILD ? { build: env.DELTA_BUILD } : {}),
    ...(cfg.agentId ? { agent_id: cfg.agentId } : {}),
    port: cfg.port,
    profile: cfg.profile,
    // Safe mode (0.2.8): observable so an operator can confirm from the edge instead of the
    // Fly log, and so the agent itself can be told (via the spine) that it is running neutral.
    safe_mode: cfg.safeMode,
    // Effective run budget (profile + any DELTA_MAX_* / envelope overrides) — caps, not secrets.
    budget: getProfile(undefined, cfg.profile).budget,
    namespace: cfg.memoryNamespace,
    model: {
      model: cfg.provider.models[0] ?? null,
      models: cfg.provider.models,
      utility: cfg.utilityModel || null,
      // Origin only — MODEL_BASE_URL can carry credentials in userinfo/query/path
      // (e.g. https://user:key@host/…?sig=…); emit just protocol+host (codex P1).
      base_url: safeOrigin(cfg.provider.baseUrl),
      api: cfg.provider.api ?? "chat",
      // Provider identity a human recognizes (0.2.8): the primary's wire label, the full
      // failover chain, and the effort ALWAYS resolved — unset means the provider's own
      // default, so we say "default" rather than omitting the field and looking blank.
      provider: providerLabel(cfg.provider),
      provider_chain: cfg.providers.map(providerLabel),
      reasoning_effort: cfg.reasoningEffort ?? "default",
      // M4 (0.2.16): what the operator dialed vs what this lane's wire renders. `unmapped`
      // names the knobs that are set but without effect here — same computation as the boot
      // line, so the two can never disagree.
      controls: {
        speed: cfg.provider.speed ?? null,
        cache_ttl: cfg.provider.cacheTtl ?? null,
        text_verbosity: cfg.provider.textVerbosity ?? null,
        reasoning_summary: cfg.provider.reasoningSummary ?? null,
        unmapped: unmappedControls(cfg.provider),
      },
    },
    // Presence only — never the value (not even a first4/last4 slice).
    secrets_present: {
      MODEL_API_KEY: present(env.MODEL_API_KEY, env.OPENROUTER_API_KEY),
      EXA_API_KEY: present(env.EXA_API_KEY),
      DELTA_INSPECT_TOKEN: present(env.DELTA_INSPECT_TOKEN),
      DELTA_CONTROL_TOKEN: present(env.DELTA_CONTROL_TOKEN),
      TELEMETRY_TOKEN: present(env.TELEMETRY_TOKEN),
      DELTA_BROKER_AUTH: present(env.DELTA_BROKER_AUTH),
      DELTA_MCP_REFRESH: present(env.DELTA_MCP_REFRESH_TOKEN, env.DELTA_MCP_REFRESH_FILE),
      DELTA_VAULT_KEY: present(env.DELTA_VAULT_KEY),
    },
    tools: {
      mcp: toolNames.filter((n) => n.includes("__")).sort(),
      builtin: toolNames.filter((n) => !n.includes("__")).sort(),
    },
    mcp_servers: cfg.mcpServers.map((s) => ({ name: s.name, transport: s.transport })),
    // The bundle files the Cockpit shows — the two markdown layers + vocab, whichever
    // EXIST on disk (so a dev never sees a phantom ★ that 404s). DELTA.md is the writable
    // self-file; POLICY.md + vocab.json are operator-owned (read-only to the agent).
    operator_files: ["DELTA.md", "POLICY.md", "vocab.json", "PROMPT_CONTEXT.md"].filter((f) =>
      existsSync(resolve(cfg.workspace, f)),
    ),
    vocab: cfg.vocab,
  };
}

/** The bundle collapsed to two markdown files (DELTA.md + POLICY.md); the old
 * charter/playbook/steering knobs are gone (codex #20). Warn LOUDLY when a legacy env
 * is still set so its content isn't silently dropped — the operator must move it into
 * DELTA.md or POLICY.md by hand (there is no safe automatic mapping for freeform
 * steering, and a multi-file charter list can't collapse to one file cleanly). */
function warnLegacyBundleEnv(env: Record<string, string | undefined>): void {
  const legacy: Array<[string, string]> = [
    ["DELTA_PLAYBOOK_FILE", "POLICY.md (rename the file to POLICY.md; the path is now fixed)"],
    ["DELTA_STEERING_FILE", "DELTA.md or POLICY.md (AGENTS.md is gone — move its content by hand)"],
    ["DELTA_CHARTER_FILES", "DELTA.md (the self-file; the path is now fixed)"],
    [
      "DELTA_CHARTER_TOOL",
      "DELTA.md (live remote-charter override removed — identity is the file)",
    ],
    ["DELTA_PLAYBOOK_MAX_TOKENS", "DELTA_POLICY_MAX_TOKENS"],
    ["DELTA_STEERING_MAX_TOKENS", "DELTA_SELF_MAX_TOKENS"],
  ];
  for (const [name, to] of legacy)
    if (env[name] !== undefined)
      console.error(
        `delta: ${name} is no longer used (the bundle is now DELTA.md + POLICY.md) — its value is IGNORED. Migrate it to ${to}.`,
      );
}

/** The vault master key: the FILE form wins (it keeps the key out of the process environment
 * block a same-UID process can snapshot), falling back to the inline env var. A configured but
 * unreadable/empty key file is a loud failure, not a silent downgrade to no-vault. */
function vaultKey(env: Record<string, string | undefined>): string | undefined {
  const path = env.DELTA_VAULT_KEY_FILE;
  if (path) {
    const contents = readIfExists(resolve(path))?.trim();
    if (contents) return contents;
    console.error(
      `delta: DELTA_VAULT_KEY_FILE='${path}' is missing, unreadable, or empty — the vault will NOT start. Fix the path or unset it.`,
    );
    return undefined;
  }
  return env.DELTA_VAULT_KEY || undefined;
}

/** Read a file if it exists, else undefined — a runaway/unreadable file never crashes
 * boot (config style: fail-open). Used for the bundle's optional vocab.json. */
function readIfExists(path: string): string | undefined {
  try {
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  } catch {
    return undefined;
  }
}

/** Reduce a base URL to `protocol//host` (host includes port), dropping userinfo,
 *  path, query, and fragment — anywhere a credential could hide. Unparseable → "". */
function safeOrigin(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return "";
  }
}

/** The friendly provider label a human recognizes on a status surface (0.2.8): the wire
 * identity, not the raw base_url. A broker credential is a ChatGPT/Codex subscription
 * sign-in (checked first — it mints OpenAI tokens, so it outranks the api hint); otherwise
 * derived from the wire api, then the host (OpenRouter by substring, else the bare host). */
export function providerLabel(p: ProviderConfig): string {
  if (p.credential instanceof BrokerCredential) return "codex-sign-in";
  if (p.api === "anthropic") return "anthropic-native";
  if (p.api === "responses") return "openai-native";
  let host = "";
  try {
    host = new URL(p.baseUrl).host;
  } catch {}
  if (host.includes("openrouter")) return "openrouter";
  return host || "custom";
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw ?? fallback);
  return Number.isFinite(n) ? Math.max(1, Math.floor(n)) : fallback;
}

function parseSkillsMode(raw: string | undefined): SkillsMode {
  if (!raw || raw === "mcp") return "mcp";
  if (raw === "local" || raw === "off") return raw;
  console.error(`delta: DELTA_SKILLS='${raw}' is not recognized (mcp, local, off) — using mcp.`);
  return "mcp";
}

/** Like positiveInt but allows 0 (a disable sentinel). Blank/NaN/Infinity → fallback, so a
 *  malformed value can never reach setInterval as a busy-loop (NaN→0) or invalid delay. */
function nonNegativeMs(raw: string | undefined, fallback: number): number {
  const n = Number(raw ?? fallback);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/** Hosts allowed to receive a subscription (broker-minted) bearer. Default: the ChatGPT
 * Codex backend. This is an ALLOWLIST, not a denylist (codex H3) — a typo'd or hostile
 * MODEL_BASE_URL must never receive the subscription token. Extend via
 * DELTA_BROKER_ALLOWED_HOSTS (comma list) for a different Codex-compatible host. */
function trustedSubscriptionHosts(env: Record<string, string | undefined>): string[] {
  return (env.DELTA_BROKER_ALLOWED_HOSTS ?? "chatgpt.com")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
/** Is `base` an HTTPS URL whose host EXACTLY matches an allowlisted host (codex P1)? Exact match,
 * not subdomain-suffix — `evil.chatgpt.com` must not inherit `chatgpt.com`'s trust; a real
 * subdomain backend is listed explicitly. Plaintext http is rejected: a subscription bearer must
 * never cross the wire unencrypted. */
function subscriptionBaseAllowed(base: string, env: Record<string, string | undefined>): boolean {
  let u: URL;
  try {
    u = new URL(base);
  } catch {
    return false;
  }
  if (u.protocol !== "https:") return false;
  return trustedSubscriptionHosts(env).includes(u.hostname.toLowerCase());
}
/** The mint URL carries the machine gateway token, so it must be HTTPS — except a loopback host,
 * which is how local dev / tests / a same-VM broker sidecar run (codex P1). Invalid → false. */
function mintUrlOk(u: string): boolean {
  try {
    const url = new URL(u);
    return url.protocol === "https:" || LOCAL_HOSTS.has(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Read a canonical env var, falling back to a deprecated legacy name (codex T2). Warns when
 * both are set and disagree, so a stale legacy value can't silently win. Canonical wins. */
function aliased(
  env: Record<string, string | undefined>,
  canonical: string,
  legacy: string,
): string | undefined {
  const c = env[canonical];
  const l = env[legacy];
  if (c !== undefined && l !== undefined && c !== l) {
    console.error(
      `delta: both ${canonical} and ${legacy} are set and differ — using ${canonical} (${legacy} is deprecated).`,
    );
  }
  return c ?? l;
}

const RESERVED_HEADERS = new Set([
  // Auth / account — a static header must never clobber the credential's own.
  "authorization",
  "x-api-key",
  "chatgpt-account-id",
  "anthropic-version",
  "anthropic-beta",
  // Protocol / framing — the engine owns these.
  "content-type",
  "content-length",
  "host",
  // Hop-by-hop / sensitive (codex P2) — never operator-settable static headers.
  "proxy-authorization",
  "proxy-authenticate",
  "cookie",
  "connection",
  "transfer-encoding",
  "trailer",
  "te",
  "upgrade",
  "keep-alive",
  "proxy-connection",
]);
/** Parse static provider headers (T1): a JSON object of extra request headers a bundle supplies
 * (e.g. `originator` for the Codex backend). Names are lowercased so header precedence is
 * deterministic (engine auth/protocol headers always win); reserved auth/protocol/account names
 * are REJECTED; malformed input FAILS LOUDLY (throws at boot) rather than silently running without
 * a header the operator set — codex H1/T1. Empty/absent → undefined. */
function parseModelHeaders(
  raw: string | undefined,
  source: string,
): Record<string, string> | undefined {
  if (!raw) return undefined;
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    throw new Error(`${source} is not valid JSON`);
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new Error(`${source} must be a JSON object of header name→value`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = k.trim().toLowerCase();
    if (!key) continue;
    if (RESERVED_HEADERS.has(key))
      throw new Error(`${source} may not set the reserved header '${key}'`);
    if (typeof v !== "string") throw new Error(`${source}['${k}'] must be a string`);
    // Reject syntactically invalid header names/values (illegal token chars, CRLF injection)
    // by round-tripping through the platform Headers parser (codex P2).
    try {
      new Headers([[key, v]]);
    } catch {
      throw new Error(`${source}['${k}'] is not a valid HTTP header name/value`);
    }
    out[key] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Parse the DELTA_PROVIDERS cascade (§C / G1c): a JSON array of fallback
 * providers, tried in order after the primary on a failover-worthy error. Each
 * entry: { baseUrl, models?, api?, label?, apiKey?, apiKeyEnv?, brokerMintUrl?,
 * brokerAuthEnv? }. `models` defaults to the primary's; a broker entry mints its
 * bearer, a keyed entry reads apiKey / apiKeyEnv. Malformed → ignored, never fatal
 * (a Delta must boot on its primary alone). */
function parseFallbackProviders(
  env: Record<string, string | undefined>,
  primaryModels: string[],
): ProviderConfig[] {
  if (!env.DELTA_PROVIDERS) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(env.DELTA_PROVIDERS);
  } catch {
    console.error("delta: DELTA_PROVIDERS is not valid JSON — ignoring the failover cascade.");
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out: ProviderConfig[] = [];
  for (const [i, e] of raw.entries()) {
    const p = e as Record<string, unknown>;
    if (typeof p.baseUrl !== "string" || !p.baseUrl) continue;
    const models = Array.isArray(p.models)
      ? (p.models as string[])
      : typeof p.models === "string"
        ? [p.models]
        : primaryModels;
    const apiKeyEnv = typeof p.apiKeyEnv === "string" ? env[p.apiKeyEnv] : undefined;
    const cfg: ProviderConfig = {
      baseUrl: p.baseUrl,
      apiKey: (typeof p.apiKey === "string" ? p.apiKey : apiKeyEnv) ?? "",
      models,
      label: typeof p.label === "string" ? p.label : `fallback-${i + 1}`,
      ...(p.api === "anthropic" || p.api === "responses"
        ? { api: p.api as "anthropic" | "responses" }
        : {}),
      // Opt a custom proxy in (or a documented host out) of `prompt_cache_key`. Booleans only:
      // a truthy string would silently enable it on an endpoint nobody verified, which is the
      // failure this flag exists to prevent (codex P2 — it was advertised but unreachable here).
      ...(typeof p.promptCacheKey === "boolean" ? { promptCacheKey: p.promptCacheKey } : {}),
    };
    if (typeof p.brokerMintUrl === "string") {
      // Same allowlist guard as the primary (codex H3): a subscription token may only go to a
      // host on the allowlist — never a metered/typo'd/hostile base. Otherwise drop the credential.
      if (!subscriptionBaseAllowed(cfg.baseUrl, env)) {
        console.error(
          `delta: fallback provider '${cfg.label}' has a broker mint URL but its base '${cfg.baseUrl}' is not on the subscription-token allowlist — refusing to leak a subscription token. Ignoring its broker credential.`,
        );
      } else if (!mintUrlOk(p.brokerMintUrl)) {
        console.error(
          `delta: fallback provider '${cfg.label}' has an invalid or non-HTTPS broker mint URL — ignoring its broker credential.`,
        );
      } else {
        const auth = typeof p.brokerAuthEnv === "string" ? env[p.brokerAuthEnv] : undefined;
        cfg.credential = new BrokerCredential(p.brokerMintUrl, auth);
      }
    }
    out.push(cfg);
  }
  return out;
}

/** Build a broker credential only when it's safe: a valid mint URL AND a model endpoint whose
 * host is on the subscription allowlist (codex H3). Sending a ChatGPT/Codex subscription token
 * to any other host — an OpenRouter base, a typo, a hostile URL — would leak it, so we refuse
 * and log. The mint URL (which carries the machine gateway token) must also be a valid URL. */
function brokerCredential(env: Record<string, string | undefined>): {
  credential?: BrokerCredential;
} {
  // T2: the control plane emits DELTA_BROKER_TOKEN_URL; DELTA_BROKER_MINT_URL is the legacy name.
  const mintUrl = aliased(env, "DELTA_BROKER_TOKEN_URL", "DELTA_BROKER_MINT_URL");
  if (!mintUrl) return {};
  if (!mintUrlOk(mintUrl)) {
    console.error(
      "delta: the broker mint URL is not a valid HTTPS (or loopback) URL — refusing to send the machine gateway token over it. Ignoring the broker credential.",
    );
    return {};
  }
  const base = env.MODEL_BASE_URL ?? "";
  if (!subscriptionBaseAllowed(base, env)) {
    console.error(
      `delta: a broker mint URL is set but MODEL_BASE_URL '${base || "(unset)"}' is not on the subscription-token allowlist (${trustedSubscriptionHosts(env).join(", ")}) — refusing to send a subscription token to an untrusted host. Point MODEL_BASE_URL at the Codex backend or extend DELTA_BROKER_ALLOWED_HOSTS. Using the static key instead.`,
    );
    return {};
  }
  return { credential: new BrokerCredential(mintUrl, env.DELTA_BROKER_AUTH) };
}

/** MCP servers from a JSON env var (hot-reloadable via /admin later). Malformed
 * config is ignored, never fatal — a Delta must still boot without its MCP. */
function parseMcpServers(raw: string | undefined): McpServerConfig[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    // Fail-open like the rest of config — but NEVER silently: a malformed value used to
    // return [] with no trace, so the agent booted tool-less and burned a full model run
    // before anyone noticed. Make it loud (codex/Aperture field report).
    console.error(
      `delta: DELTA_MCP_SERVERS is not valid JSON — IGNORED, booting with no MCP backends: ${String(e)}`,
    );
    return [];
  }
  if (!Array.isArray(parsed)) {
    console.error(
      "delta: DELTA_MCP_SERVERS must be a JSON array — IGNORED, booting with no MCP backends.",
    );
    return [];
  }
  const out: McpServerConfig[] = [];
  parsed.forEach((entry, i) => {
    const v = normalizeMcpEntry(entry, i);
    if (v) out.push(v);
  });
  return out;
}

/** Validate + normalize one DELTA_MCP_SERVERS entry, returning null (with a loud boot
 *  warning) for anything unusable. Two footguns this closes: a single bad entry silently
 *  vanishing, and a MISSING `transport` — which used to fall through to the stdio branch
 *  and crash on `Bun.spawn(undefined)` ("cmd must be an array"). A missing transport is
 *  now inferred from the entry shape (url → http, command → stdio) so the common omission
 *  just works, and is stamped onto the returned object so the downstream branch reads it. */
function normalizeMcpEntry(entry: unknown, index: number): McpServerConfig | null {
  const at = `DELTA_MCP_SERVERS[${index}]`;
  if (!entry || typeof entry !== "object") {
    console.error(`delta: ${at} is not an object — skipped.`);
    return null;
  }
  const e = entry as Record<string, unknown>;
  const name = typeof e.name === "string" && e.name ? e.name : undefined;
  if (!name) {
    console.error(`delta: ${at} has no "name" — skipped.`);
    return null;
  }
  let transport = e.transport;
  if (transport === undefined) {
    transport = typeof e.url === "string" ? "http" : Array.isArray(e.command) ? "stdio" : undefined;
    if (transport)
      console.error(`delta: ${at} (${name}) has no "transport" — inferred "${transport}".`);
  }
  if (transport === "http") {
    if (typeof e.url !== "string" || !e.url) {
      console.error(`delta: ${at} (${name}) is transport:http but has no "url" — skipped.`);
      return null;
    }
    return { ...e, transport: "http" } as McpServerConfig;
  }
  if (transport === "stdio") {
    if (
      !Array.isArray(e.command) ||
      e.command.length === 0 ||
      !e.command.every((c) => typeof c === "string" && c.length > 0)
    ) {
      // Reject non-string / empty elements too, not just a non-array: `[null]` or `[""]`
      // would pass a length check and then throw synchronously inside Bun.spawn. Better a
      // clear config-time skip than a spawn crash (the boot loop catches that too now).
      console.error(
        `delta: ${at} (${name}) is transport:stdio but "command" is not a non-empty array of strings — skipped.`,
      );
      return null;
    }
    return { ...e, transport: "stdio" } as McpServerConfig;
  }
  console.error(
    `delta: ${at} (${name}) has an unknown transport ${JSON.stringify(e.transport)} — skipped.`,
  );
  return null;
}
