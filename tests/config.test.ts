import { describe, expect, it } from "vitest";

import {
  matchesModel,
  mergeHeaders,
  normalizeConfig,
  providerId,
  snapshotConfig,
} from "../src/config.js";
import type { NormalizedRouterConfig } from "../src/config.js";
import { KerfError } from "../src/errors.js";
import type {
  Cooldown,
  CooldownStore,
  ModelDefinition,
  ModelMatcher,
  ProviderConfig,
  RouterConfig,
  RouterHooks,
  StreamEvent,
  Transport,
} from "../src/types.js";

async function* emptyStream(): AsyncGenerator<StreamEvent> {
  yield* [] as StreamEvent[];
}

const testTransport: Transport = {
  complete: async () => ({
    route: { provider: "custom", model: "model-1" },
    text: "",
    toolCalls: [],
    finishReason: "stop",
  }),
  stream: () => emptyStream(),
};

function createStore(): CooldownStore {
  const entries = new Map<string, Cooldown>();
  return {
    async get(key) {
      return entries.get(key);
    },
    async set(cooldown) {
      entries.set(cooldown.key, cooldown);
    },
    async list() {
      return [...entries.values()];
    },
  };
}

const openaiProvider: ProviderConfig = {
  kind: "openai",
  defaultModel: "gpt-6-luna",
  allow: ["gpt-6*"],
};

const anthropicProvider: ProviderConfig = {
  kind: "anthropic",
  defaultModel: "claude-haiku-5-5",
  allow: ["claude-*"],
};

const defaultPolicy = {
  fallbackOn: ["rate_limited", "provider_unavailable", "timeout"],
  cooldownOn: ["rate_limited", "provider_unavailable"],
  defaultCooldownMs: 60_000,
  maxCooldownMs: 86_400_000,
  maxAttempts: 8,
  retry: {
    maxRetries: 0,
    baseDelayMs: 250,
    maxDelayMs: 2_000,
  },
};

// The plan leaves the internal effective-ladder field name unspecified, so read
// whichever of the two documented spellings the normalized config exposes.
function effectiveLadder(config: NormalizedRouterConfig): readonly string[] {
  const record = config as unknown as {
    ladder?: readonly string[];
    fallback?: readonly string[];
  };
  return record.ladder ?? record.fallback ?? [];
}

function expectConfigurationError(config: RouterConfig): void {
  let caught: unknown;
  try {
    normalizeConfig(config);
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(KerfError);
  if (caught instanceof KerfError) {
    expect(caught.code).toBe("configuration");
    expect(caught.message.length).toBeGreaterThan(0);
  }
}

describe("matchesModel", () => {
  it("supports anchored wildcard prefixes", () => {
    expect(matchesModel("gpt-6-luna", ["gpt-6*"])).toBe(true);
    expect(matchesModel("other-gpt-6-luna", ["gpt-6*"])).toBe(false);
    expect(matchesModel("claude-sonnet-5-5", ["claude-*"])).toBe(true);
    expect(matchesModel("gpt-6.2-sol", ["gpt-6*", "claude-*"])).toBe(true);
  });

  it("treats regex metacharacters as literal except for the wildcard", () => {
    expect(matchesModel("gpt-6x2-sol", ["gpt-6.2-sol"])).toBe(false);
    expect(matchesModel("gpt-6.2-sol", ["gpt-6.2-sol"])).toBe(true);
    expect(matchesModel("gpt-6.2-sol-extra", ["gpt-6.2-sol"])).toBe(false);
  });

  it("distinguishes an omitted allowlist from an empty one", () => {
    expect(matchesModel("any-model")).toBe(true);
    expect(matchesModel("any-model", [])).toBe(false);
  });

  it("supports regular expression matchers", () => {
    expect(matchesModel("gpt-6-test", [/^gpt-6-/])).toBe(true);
    expect(matchesModel("claude-test", [/^gpt-6-/])).toBe(false);
  });

  it("supports deterministic stateful regular expressions", () => {
    const matcher = /^gpt-/g;

    expect(matchesModel("gpt-test", [matcher])).toBe(true);
    expect(matchesModel("gpt-test", [matcher])).toBe(true);
    expect(matchesModel("gpt-test", [matcher])).toBe(true);
    expect(matcher.lastIndex).toBe(0);
  });

  it("supports frozen global and sticky regular expressions without mutating lastIndex", () => {
    const frozenGlobal = Object.freeze(/^gpt-/g);
    const frozenSticky = Object.freeze(/^claude-/y);

    expect(matchesModel("gpt-test", [frozenGlobal])).toBe(true);
    expect(matchesModel("gpt-test", [frozenGlobal])).toBe(true);
    expect(matchesModel("other-test", [frozenGlobal])).toBe(false);
    expect(frozenGlobal.lastIndex).toBe(0);

    expect(matchesModel("claude-test", [frozenSticky])).toBe(true);
    expect(matchesModel("claude-test", [frozenSticky])).toBe(true);
    expect(frozenSticky.lastIndex).toBe(0);
  });

  it("preserves sticky RegExp anchoring semantics without mutating lastIndex", () => {
    const sticky = /gpt-/y;
    const frozenSticky = Object.freeze(/gpt-/y);

    expect(matchesModel("gpt-6-luna", [sticky])).toBe(true);
    expect(matchesModel("gpt-6-luna", [sticky])).toBe(true);
    expect(matchesModel("other-gpt-6-luna", [sticky])).toBe(false);
    expect(matchesModel("other-gpt-6-luna", [sticky])).toBe(false);
    expect(sticky.lastIndex).toBe(0);

    expect(matchesModel("gpt-6-luna", [frozenSticky])).toBe(true);
    expect(matchesModel("gpt-6-luna", [frozenSticky])).toBe(true);
    expect(matchesModel("other-gpt-6-luna", [frozenSticky])).toBe(false);
    expect(matchesModel("other-gpt-6-luna", [frozenSticky])).toBe(false);
    expect(frozenSticky.lastIndex).toBe(0);

    expect(matchesModel("other-gpt-6-luna", [frozenSticky, "other-gpt-6-luna"])).toBe(true);
  });

  it("supports predicate matchers", () => {
    const predicate = (model: string): boolean => model.startsWith("custom-");

    expect(matchesModel("custom-1", [predicate])).toBe(true);
    expect(matchesModel("other-1", [predicate])).toBe(false);
  });
});

describe("providerId", () => {
  it("returns the canonical id for built-in providers", () => {
    expect(providerId({ kind: "opencode-go", defaultModel: "deepseek-v4.1-flash" })).toBe(
      "opencode-go",
    );
    expect(providerId({ kind: "openai", defaultModel: "gpt-6-luna" })).toBe("openai");
    expect(providerId({ kind: "anthropic", defaultModel: "claude-haiku-5-5" })).toBe("anthropic");
    expect(
      providerId({
        kind: "openai-compatible",
        baseURL: "http://127.0.0.1:1234/v1",
        defaultModel: "local-model",
      }),
    ).toBe("openai-compatible");
  });

  it("prefers an explicit id", () => {
    expect(providerId({ kind: "openai", id: "primary-openai", defaultModel: "gpt-6-luna" })).toBe(
      "primary-openai",
    );
    expect(
      providerId({
        kind: "custom",
        id: "my-transport",
        defaultModel: "model-1",
        transport: testTransport,
      }),
    ).toBe("my-transport");
  });
});

describe("mergeHeaders", () => {
  it("normalizes header names case-insensitively", () => {
    expect(mergeHeaders({ "Content-Type": "application/json", "X-Request-Id": "abc" })).toEqual({
      "content-type": "application/json",
      "x-request-id": "abc",
    });
  });

  it("merges every HeadersInit shape with later sources winning", () => {
    expect(
      mergeHeaders(
        { "X-Token": "first" },
        new Headers({ "x-token": "second" }),
        [["X-Extra", "third"]],
        undefined,
      ),
    ).toEqual({
      "x-token": "second",
      "x-extra": "third",
    });
  });

  it("strips reserved authentication headers", () => {
    const merged = mergeHeaders(
      {
        Authorization: "Bearer secret",
        "X-Api-Key": "sk-secret",
        "X-OpenCode-Session": "session-1",
        "X-Safe": "yes",
      },
      { authorization: "Bearer other", "X-API-KEY": "sk-other" },
    );

    expect(merged).toEqual({ "x-safe": "yes" });
  });
});

describe("normalizeConfig", () => {
  it("applies the documented defaults", () => {
    const normalized = normalizeConfig({ providers: [openaiProvider, anthropicProvider] });

    expect(effectiveLadder(normalized)).toEqual(["openai", "anthropic"]);
    expect(normalized.providers).toHaveLength(2);
    expect(normalized.timeoutMs).toBe(30_000);
    expect(normalized.policy).toEqual(defaultPolicy);
    expect(normalized.headers).toEqual({});
    expect(normalized.cooldowns).toBeUndefined();
    expect(normalized.hooks).toBeUndefined();
  });

  it("merges a partial policy over the defaults and preserves explicit settings", () => {
    const store = createStore();
    const hooks: RouterHooks = { onEvent: () => undefined };

    const normalized = normalizeConfig({
      providers: [openaiProvider],
      fallback: ["openai"],
      policy: {
        maxAttempts: 3,
        retry: { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 100 },
      },
      cooldowns: store,
      timeoutMs: 1_234,
      headers: { "X-Trace": "trace-1" },
      hooks,
    });

    expect(effectiveLadder(normalized)).toEqual(["openai"]);
    expect(normalized.timeoutMs).toBe(1_234);
    expect(normalized.policy.maxAttempts).toBe(3);
    expect(normalized.policy.retry).toEqual({ maxRetries: 2, baseDelayMs: 10, maxDelayMs: 100 });
    expect(normalized.policy.fallbackOn).toEqual(defaultPolicy.fallbackOn);
    expect(normalized.policy.cooldownOn).toEqual(defaultPolicy.cooldownOn);
    expect(normalized.policy.defaultCooldownMs).toBe(60_000);
    expect(normalized.policy.maxCooldownMs).toBe(86_400_000);
    expect(normalized.headers).toEqual({ "x-trace": "trace-1" });
    expect(normalized.cooldowns).toBe(store);
    expect(normalized.hooks).toBe(hooks);
  });

  const invalidConfigs: readonly (readonly [string, RouterConfig])[] = [
    ["an empty provider list", { providers: [] }],
    [
      "duplicate provider ids",
      {
        providers: [
          { kind: "openai", id: "duplicate", defaultModel: "gpt-6-luna" },
          { kind: "anthropic", id: "duplicate", defaultModel: "claude-haiku-5-5" },
        ],
      },
    ],
    ["an unknown fallback id", { providers: [openaiProvider], fallback: ["missing"] }],
    ["a zero timeout", { providers: [openaiProvider], timeoutMs: 0 }],
    ["a negative timeout", { providers: [openaiProvider], timeoutMs: -1 }],
    ["a non-finite timeout", { providers: [openaiProvider], timeoutMs: Number.NaN }],
    ["an infinite timeout", { providers: [openaiProvider], timeoutMs: Number.POSITIVE_INFINITY }],
    [
      "a default model outside its own allowlist",
      {
        providers: [{ kind: "openai", id: "openai", defaultModel: "gpt-6-luna", allow: ["claude-*"] }],
      },
    ],
    [
      "a default model outside its own predicate allowlist",
      {
        providers: [
          {
            kind: "openai",
            id: "openai",
            defaultModel: "gpt-6-luna",
            allow: [(model: string) => model.startsWith("claude-")],
          },
        ],
      },
    ],
    ["a zero maxAttempts", { providers: [openaiProvider], policy: { maxAttempts: 0 } }],
    ["a negative maxAttempts", { providers: [openaiProvider], policy: { maxAttempts: -2 } }],
    ["a fractional maxAttempts", { providers: [openaiProvider], policy: { maxAttempts: 1.5 } }],
    [
      "a negative retry count",
      {
        providers: [openaiProvider],
        policy: { retry: { maxRetries: -1, baseDelayMs: 10, maxDelayMs: 100 } },
      },
    ],
    [
      "a negative retry base delay",
      {
        providers: [openaiProvider],
        policy: { retry: { maxRetries: 0, baseDelayMs: -1, maxDelayMs: 100 } },
      },
    ],
    [
      "a retry max delay below the base delay",
      {
        providers: [openaiProvider],
        policy: { retry: { maxRetries: 1, baseDelayMs: 500, maxDelayMs: 100 } },
      },
    ],
    ["a negative default cooldown", { providers: [openaiProvider], policy: { defaultCooldownMs: -1 } }],
    ["a zero max cooldown", { providers: [openaiProvider], policy: { maxCooldownMs: 0 } }],
    [
      "a default cooldown above the max cooldown",
      {
        providers: [openaiProvider],
        policy: { defaultCooldownMs: 10_000, maxCooldownMs: 1_000 },
      },
    ],
  ];

  it.each(invalidConfigs)("rejects %s with a configuration error", (_name, config) => {
    expectConfigurationError(config);
  });
});

describe("snapshotConfig", () => {
  it("snapshots containers without cloning caller-owned capabilities", () => {
    const store = createStore();
    const hooks: RouterHooks = { onEvent: () => undefined };
    const fetchFn: typeof globalThis.fetch = async () => {
      throw new Error("fetch must not be called during snapshotting");
    };
    const predicate: ModelMatcher = (model) => model.startsWith("custom-");
    const allow: ModelMatcher[] = ["custom-*", predicate];
    const capabilities = { tools: true, jsonSchema: false };
    const modelDef: ModelDefinition = { id: "custom-1", name: "Custom 1", capabilities };
    const models: ModelDefinition[] = [modelDef];
    const retry = { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 100 };
    const headers: Record<string, string> = { "x-trace": "trace-1" };
    const fallback: string[] = ["custom"];
    const providers: ProviderConfig[] = [
      {
        kind: "custom",
        id: "custom",
        defaultModel: "custom-1",
        transport: testTransport,
        fetch: fetchFn,
        allow,
        models,
      },
    ];

    const config: RouterConfig = {
      providers,
      fallback,
      policy: { retry },
      cooldowns: store,
      headers,
      hooks,
    };

    const snapshot = snapshotConfig(config);

    providers.push({ kind: "openai", defaultModel: "gpt-6-luna" });
    fallback.push("openai");
    allow.push("gpt-6*");
    modelDef.name = "Mutated";
    capabilities.tools = false;
    capabilities.jsonSchema = true;
    models.push({ id: "custom-2" });
    retry.maxRetries = 99;
    headers["x-trace"] = "mutated";

    expect(snapshot.providers).toHaveLength(1);
    expect(snapshot.fallback).toEqual(["custom"]);
    expect(snapshot.policy?.retry).toEqual({ maxRetries: 2, baseDelayMs: 10, maxDelayMs: 100 });
    expect(snapshot.headers).toEqual({ "x-trace": "trace-1" });

    const provider = snapshot.providers[0] as Extract<ProviderConfig, { kind: "custom" }>;
    expect(provider.allow).toEqual(["custom-*", predicate]);
    expect(provider.allow?.[1]).toBe(predicate);
    expect(provider.models).toEqual([
      { id: "custom-1", name: "Custom 1", capabilities: { tools: true, jsonSchema: false } },
    ]);
    expect(provider.fetch).toBe(fetchFn);
    expect(provider.transport).toBe(testTransport);
    expect(snapshot.cooldowns).toBe(store);
    expect(snapshot.hooks).toBe(hooks);
  });
});
