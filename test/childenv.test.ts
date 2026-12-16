import { describe, expect, test } from "bun:test";
import { childEnv } from "../src/builtins";

const source = {
  PATH: "/bin",
  HOME: "/home/delta",
  LANG: "en_US.UTF-8",
  LC_ALL: "C",
  MODEL_API_KEY: "provider-secret",
  OPENROUTER_API_KEY: "unused-provider-secret",
  DELTA_MODEL_PRIMARY: "example/model",
  DELTA_MODEL: "legacy/model",
  DELTA_MCP_REFRESH_TOKEN: "knowledge base-secret",
  DELTA_BROKER_AUTH: "broker-secret",
  DELTA_CONTROL_TOKEN: "control-secret",
  TELEMETRY_TOKEN: "telemetry-secret",
  // The crown jewels: the knowledge base MCP's bearer rides INSIDE this JSON, and inline
  // fallback-provider keys ride inside DELTA_PROVIDERS  -  neither may cross to a child.
  DELTA_MCP_SERVERS:
    '[{"name":"knowledge base","headers":{"authorization":"Bearer knowledge base-mcp-secret"}}]',
  DELTA_PROVIDERS: '[{"baseUrl":"https://x","apiKey":"inline-provider-secret"}]',
};

describe("childEnv", () => {
  test("code CLI receives only non-secret process plumbing", () => {
    expect(childEnv("code", source)).toEqual({
      PATH: "/bin",
      HOME: "/home/delta",
      LANG: "en_US.UTF-8",
      LC_ALL: "C",
    });
  });

  test("subagent receives its model route but no daemon service tokens", () => {
    const env = childEnv("subagent", source);
    expect(env.PATH).toBe("/bin");
    expect(env.HOME).toBe("/home/delta");
    expect(env.MODEL_API_KEY).toBe("provider-secret");
    expect(env.OPENROUTER_API_KEY).toBeUndefined();
    expect(env.DELTA_MODEL_PRIMARY).toBe("example/model");
    expect(env.DELTA_MODEL).toBe("legacy/model");
    for (const key of [
      "DELTA_MCP_REFRESH_TOKEN",
      "DELTA_BROKER_AUTH",
      "DELTA_CONTROL_TOKEN",
      "TELEMETRY_TOKEN",
      "DELTA_MCP_SERVERS", // the knowledge base bearer lives in here
      "DELTA_PROVIDERS", // inline provider keys live in here
    ])
      expect(env[key]).toBeUndefined();
  });

  test("no serialized secret VALUE leaks into any child env, code or subagent", () => {
    // Belt-and-suspenders: assert on the concatenated values, not just key names  -
    // catches a future allowlist entry that would smuggle a secret through.
    const secrets = [
      "knowledge base-secret",
      "broker-secret",
      "control-secret",
      "telemetry-secret",
      "knowledge base-mcp-secret",
      "inline-provider-secret",
    ];
    for (const kind of ["code", "subagent"] as const) {
      const blob = Object.values(childEnv(kind, source)).join(" - ");
      for (const s of secrets) expect(blob).not.toContain(s);
    }
  });

  test("a parent on MODEL_API_KEY_ENV hands its child the key it actually uses", () => {
    const env = childEnv("subagent", {
      HOME: "/home/delta",
      MODEL_API_KEY: "anthropic-key",
      MODEL_API_KEY_ENV: "OPENAI_API_KEY",
      OPENAI_API_KEY: "openai-key",
    });
    expect(env.MODEL_API_KEY).toBe("openai-key");
    expect(env.OPENAI_API_KEY).toBeUndefined();
    // Pinned to its own MODEL_API_KEY, so a .env loaded in the child cannot redirect it.
    expect(env.MODEL_API_KEY_ENV).toBe("MODEL_API_KEY");
  });

  test("a selector naming a daemon secret or a missing key hands the child no key at all", () => {
    for (const name of [
      "",
      "DELTA_VAULT_KEY",
      "DELTA_BROKER_AUTH",
      "EXA_API_KEY",
      "MISSING_API_KEY",
    ]) {
      const env = childEnv("subagent", {
        HOME: "/home/delta",
        MODEL_API_KEY: "anthropic-key",
        MODEL_API_KEY_ENV: name,
        DELTA_VAULT_KEY: "vault",
        DELTA_BROKER_AUTH: "broker",
        EXA_API_KEY: "exa",
      });
      expect(env.MODEL_API_KEY).toBe("");
      expect(env.MODEL_API_KEY_ENV).toBe("MODEL_API_KEY");
      expect(env.OPENROUTER_API_KEY).toBeUndefined();
    }
  });

  test("subagent falls back to the OpenRouter key", () => {
    const env = childEnv("subagent", { HOME: "/home/delta", OPENROUTER_API_KEY: "key" });
    expect(env.OPENROUTER_API_KEY).toBe("key");
  });
});

describe("vault key isolation", () => {
  test("the vault master key never reaches a model-directed child", () => {
    const withVault = { ...source, DELTA_VAULT_KEY: "vault-master-key-must-not-travel" };
    for (const kind of ["code", "subagent"] as const) {
      const env = childEnv(kind, withVault);
      expect(env.DELTA_VAULT_KEY).toBeUndefined();
      expect(JSON.stringify(env)).not.toContain("vault-master-key-must-not-travel");
    }
  });
});

describe("a child reads the parent's workspace, so it gets the parent's room for it", () => {
  test("the prompt-size budgets and model settings pass through", () => {
    const env = childEnv("subagent", {
      PATH: "/bin",
      MODEL_API_KEY: "k",
      DELTA_POLICY_MAX_TOKENS: "2800",
      DELTA_SELF_MAX_TOKENS: "4000",
      DELTA_MODEL_PRICES: '{"m":{"in":3,"out":15}}',
      DELTA_REASONING_EFFORT: "medium",
      DELTA_STEP_MAX_TOKENS: "16000",
      DELTA_COMPACT_AT_TOKENS: "200000",
    });
    expect(env).toMatchObject({
      DELTA_POLICY_MAX_TOKENS: "2800",
      DELTA_SELF_MAX_TOKENS: "4000",
      DELTA_MODEL_PRICES: '{"m":{"in":3,"out":15}}',
      DELTA_REASONING_EFFORT: "medium",
      DELTA_STEP_MAX_TOKENS: "16000",
    });
    // Still an allowlist: a setting nobody listed stays out.
    expect(env.DELTA_COMPACT_AT_TOKENS).toBeUndefined();
    expect(childEnv("code", { DELTA_POLICY_MAX_TOKENS: "2800" })).toEqual({});
  });
});
