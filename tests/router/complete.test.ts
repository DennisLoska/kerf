import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createRouter,
  custom,
  KerfError,
  memoryCooldownStore,
  openai,
  RoutesExhaustedError,
} from "../../src/index.js";
import type {
  CooldownStore,
  ModelMatcher,
  Route,
  RouterEvent,
  Transport,
} from "../../src/types.js";
import { createRecordingFetch } from "../helpers/fetch.js";
import { fakeTransport } from "../helpers/fake-transport.js";

const REQUEST = { messages: [{ role: "user" as const, content: "hello" }] };

const CREDENTIAL_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "OPENCODE_API_KEY",
] as const;

const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  savedEnv.clear();
  for (const key of CREDENTIAL_ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
});

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  vi.useRealTimers();
});

interface ProviderOptions {
  readonly defaultModel?: string;
  readonly allow?: readonly ModelMatcher[];
  readonly headers?: HeadersInit;
  readonly quotaScope?: (route: Route) => string;
}

function providerFor(
  id: string,
  transport: Transport,
  options: ProviderOptions = {},
): ReturnType<typeof custom> {
  return custom({
    id,
    defaultModel: options.defaultModel ?? `${id}-default`,
    transport,
    ...(options.allow !== undefined ? { allow: options.allow } : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {}),
    ...(options.quotaScope !== undefined ? { quotaScope: options.quotaScope } : {}),
  });
}

async function capture(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }

  throw new Error("expected the promise to reject");
}

function failingStore(): CooldownStore {
  return {
    async get(): Promise<undefined> {
      throw new Error("disk get failed");
    },
    async set(): Promise<void> {
      throw new Error("disk set failed");
    },
    async list() {
      throw new Error("disk list failed");
    },
  };
}

describe("router.complete", () => {
  it("performs a single attempt against the primary route on success", async () => {
    const primary = fakeTransport({ completions: [{ text: "primary-ok" }] });
    const secondary = fakeTransport({ completions: [{ text: "secondary-ok" }] });
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
    });

    const completion = await router.complete(REQUEST);

    expect(completion.route).toEqual({ provider: "primary", model: "primary-default" });
    expect(completion.text).toBe("primary-ok");
    expect(primary.completionRequests).toHaveLength(1);
    expect(secondary.completionRequests).toHaveLength(0);
  });

  it("skips an unconfigured provider and selects the next eligible provider", async () => {
    const secondary = fakeTransport({ completions: [{ text: "fallback-ok" }] });
    const router = createRouter({
      providers: [
        openai({ id: "cloud", defaultModel: "gpt-test" }),
        providerFor("secondary", secondary),
      ],
    });

    const completion = await router.complete(REQUEST);

    expect(completion.route).toEqual({ provider: "secondary", model: "secondary-default" });
    expect(completion.text).toBe("fallback-ok");
    expect(secondary.completionRequests).toHaveLength(1);
  });

  it("throws auth for a pinned unconfigured provider without falling back", async () => {
    const secondary = fakeTransport({ completions: [{ text: "unused" }] });
    const router = createRouter({
      providers: [
        openai({ id: "cloud", defaultModel: "gpt-test" }),
        providerFor("secondary", secondary),
      ],
    });

    const error = await capture(router.complete({ ...REQUEST, provider: "cloud" }));

    expect(error).toBeInstanceOf(KerfError);
    expect((error as KerfError).code).toBe("auth");
    expect(secondary.completionRequests).toHaveLength(0);
  });

  it("skips a provider with an active cooldown", async () => {
    const primary = fakeTransport({ completions: [{ text: "unused" }] });
    const secondary = fakeTransport({ completions: [{ text: "secondary-ok" }] });
    const cooldowns = memoryCooldownStore();
    await cooldowns.set({
      key: "primary",
      provider: "primary",
      until: Date.now() + 60_000,
      reason: "rate_limited",
    });

    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
      cooldowns,
    });

    const completion = await router.complete(REQUEST);

    expect(completion.route.provider).toBe("secondary");
    expect(primary.completionRequests).toHaveLength(0);
  });

  it("records a rate-limit cooldown honoring retryAfterMs and falls back", async () => {
    const primary = fakeTransport({
      completions: [{ error: new KerfError("rate_limited", { retryAfterMs: 5_000 }) }],
    });
    const secondary = fakeTransport({ completions: [{ text: "secondary-ok" }, { text: "secondary-ok" }] });
    const cooldowns = memoryCooldownStore();
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
      cooldowns,
    });

    const before = Date.now();
    const completion = await router.complete(REQUEST);

    expect(completion.route.provider).toBe("secondary");
    const entries = await cooldowns.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.provider).toBe("primary");
    expect(entries[0]?.reason).toBe("rate_limited");
    expect(entries[0]!.until).toBeGreaterThanOrEqual(before + 5_000);
    expect(entries[0]!.until).toBeLessThanOrEqual(Date.now() + 5_000);

    await router.complete(REQUEST);
    expect(primary.completionRequests).toHaveLength(1);
    expect(secondary.completionRequests).toHaveLength(2);
  });

  it("clamps provider retry hints to maxCooldownMs", async () => {
    const primary = fakeTransport({
      completions: [{ error: new KerfError("rate_limited", { retryAfterMs: 86_400_000 }) }],
    });
    const secondary = fakeTransport({ completions: [{ text: "secondary-ok" }] });
    const cooldowns = memoryCooldownStore();
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
      cooldowns,
      policy: { maxCooldownMs: 1_000 },
    });

    const before = Date.now();
    await router.complete(REQUEST);
    const after = Date.now();

    const entries = await cooldowns.list();
    expect(entries[0]!.until).toBeGreaterThanOrEqual(before + 1_000);
    expect(entries[0]!.until).toBeLessThanOrEqual(after + 1_000);
  });

  it("uses the default cooldown for provider_unavailable and falls back", async () => {
    const primary = fakeTransport({
      completions: [{ error: new KerfError("provider_unavailable") }],
    });
    const secondary = fakeTransport({ completions: [{ text: "secondary-ok" }] });
    const cooldowns = memoryCooldownStore();
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
      cooldowns,
      policy: { defaultCooldownMs: 2_000 },
    });

    const before = Date.now();
    const completion = await router.complete(REQUEST);

    expect(completion.route.provider).toBe("secondary");
    const entries = await cooldowns.list();
    expect(entries[0]?.reason).toBe("provider_unavailable");
    expect(entries[0]!.until - before).toBeGreaterThanOrEqual(2_000);
    expect(entries[0]!.until - before).toBeLessThanOrEqual(2_100);
  });

  it("falls back on a timeout while the global deadline has remaining budget", async () => {
    const primary = fakeTransport({ completions: [{ error: new KerfError("timeout") }] });
    const secondary = fakeTransport({ completions: [{ text: "secondary-ok" }] });
    const cooldowns = memoryCooldownStore();
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
      cooldowns,
    });

    const completion = await router.complete(REQUEST);

    expect(completion.route.provider).toBe("secondary");
    expect(primary.completionRequests).toHaveLength(1);
    expect(await cooldowns.list()).toHaveLength(0);
  });

  it("uses a shorter provider timeout without resetting the global deadline", async () => {
    vi.useFakeTimers();
    const primary = fakeTransport({ completions: [{ type: "wait-for-abort" }] });
    const secondary = fakeTransport({ completions: [{ type: "wait-for-abort" }] });
    const router = createRouter({
      providers: [
        custom({ id: "primary", defaultModel: "primary-default", transport: primary, timeoutMs: 20 }),
        providerFor("secondary", secondary),
      ],
      timeoutMs: 50,
    });
    const pending = router.complete(REQUEST);
    const rejection = expect(pending).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(20);
    expect(secondary.completionRequests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30);
    await rejection;
    expect(primary.completionRequests[0]?.signal.aborted).toBe(true);
    expect(secondary.completionRequests[0]?.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels retry backoff on caller abort without another generation", async () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    const primary = fakeTransport({ completions: [{ error: new KerfError("timeout") }] });
    const secondary = fakeTransport({ completions: [{ text: "unused" }] });
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
      policy: { retry: { maxRetries: 2, baseDelayMs: 100, maxDelayMs: 100 } },
    });
    const pending = router.complete({ ...REQUEST, signal: caller.signal });
    const rejection = expect(pending).rejects.toMatchObject({ code: "aborted" });
    await vi.advanceTimersByTimeAsync(10);
    expect(primary.completionRequests).toHaveLength(1);
    caller.abort();
    await rejection;
    expect(primary.completionRequests).toHaveLength(1);
    expect(secondary.completionRequests).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not fall back when an explicitly pinned provider is cooling down", async () => {
    const primary = fakeTransport();
    const secondary = fakeTransport({ completions: [{ text: "unused" }] });
    const cooldowns = memoryCooldownStore();
    await cooldowns.set({
      key: "primary", provider: "primary", until: Date.now() + 60_000, reason: "rate_limited",
    });
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
      cooldowns,
    });
    const error = await capture(router.complete({ ...REQUEST, provider: "primary" }));
    expect(error).toBeInstanceOf(RoutesExhaustedError);
    expect((error as RoutesExhaustedError).attempts).toEqual([
      { route: { provider: "primary", model: "primary-default" }, outcome: "skipped", reason: "cooldown" },
    ]);
    expect(primary.requests).toHaveLength(0);
    expect(secondary.requests).toHaveLength(0);
  });

  it("does not fall back once the global deadline is exhausted", async () => {
    vi.useFakeTimers();

    const primary = fakeTransport({ completions: [{ type: "wait-for-abort" }] });
    const secondary = fakeTransport({ completions: [{ text: "unused" }] });
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
      timeoutMs: 25,
    });

    const pending = router.complete(REQUEST);
    const rejection = expect(pending).rejects.toMatchObject({ code: "timeout" });

    await vi.advanceTimersByTimeAsync(25);
    await rejection;

    expect(secondary.completionRequests).toHaveLength(0);
  });

  it.each([
    "auth",
    "policy",
    "invalid_request",
    "aborted",
    "model_not_allowed",
  ] as const)("never falls back on a %s failure", async (code) => {
    const primary = fakeTransport({ completions: [{ error: new KerfError(code) }] });
    const secondary = fakeTransport({ completions: [{ text: "unused" }] });
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
    });

    const error = await capture(router.complete(REQUEST));

    expect(error).toBeInstanceOf(KerfError);
    expect((error as KerfError).code).toBe(code);
    expect(primary.completionRequests).toHaveLength(1);
    expect(secondary.completionRequests).toHaveLength(0);
  });

  it("throws RoutesExhaustedError with ordered sanitized attempts", async () => {
    const primary = fakeTransport({ completions: [{ error: new KerfError("rate_limited") }] });
    const secondary = fakeTransport({
      completions: [{ error: new KerfError("rate_limited") }],
    });
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
    });

    const error = await capture(router.complete(REQUEST));

    expect(error).toBeInstanceOf(RoutesExhaustedError);
    const exhausted = error as RoutesExhaustedError;
    expect(exhausted.code).toBe("routes_exhausted");
    expect(exhausted.attempts.map((attempt) => attempt.outcome)).toEqual(["failed", "failed"]);
    expect(exhausted.attempts.map((attempt) => attempt.route.provider)).toEqual([
      "primary",
      "secondary",
    ]);
    expect(exhausted.attempts.map((attempt) => ("code" in attempt ? attempt.code : undefined))).toEqual(
      ["rate_limited", "rate_limited"],
    );
    expect(JSON.stringify(exhausted.attempts)).not.toContain("authorization");
  });

  it("retries retryable failures up to the configured retry budget", async () => {
    const primary = fakeTransport({
      completions: [
        { error: new KerfError("timeout") },
        { error: new KerfError("timeout") },
        { text: "retry-ok" },
      ],
    });
    const secondary = fakeTransport({ completions: [{ text: "unused" }] });
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
      policy: { retry: { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 2 } },
    });

    const completion = await router.complete(REQUEST);

    expect(completion.route.provider).toBe("primary");
    expect(completion.text).toBe("retry-ok");
    expect(primary.completionRequests).toHaveLength(3);
    expect(secondary.completionRequests).toHaveLength(0);
  });

  it("never retries a quota-limited route while its cooldown is active", async () => {
    const primary = fakeTransport({
      completions: [{ error: new KerfError("rate_limited", { retryAfterMs: 60_000 }) }],
    });
    const secondary = fakeTransport({ completions: [{ text: "secondary-ok" }] });
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
      policy: { retry: { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 2 } },
    });

    const completion = await router.complete(REQUEST);

    expect(completion.route.provider).toBe("secondary");
    expect(primary.completionRequests).toHaveLength(1);
    expect(secondary.completionRequests).toHaveLength(1);
  });

  it("limits generation attempts to the configured maxAttempts", async () => {
    const primary = fakeTransport({ completions: [{ error: new KerfError("rate_limited") }] });
    const secondary = fakeTransport({ completions: [{ error: new KerfError("rate_limited") }] });
    const tertiary = fakeTransport({ completions: [{ text: "unused" }] });
    const router = createRouter({
      providers: [
        providerFor("primary", primary),
        providerFor("secondary", secondary),
        providerFor("tertiary", tertiary),
      ],
      policy: { maxAttempts: 2 },
    });

    const error = await capture(router.complete(REQUEST));

    expect(error).toBeInstanceOf(RoutesExhaustedError);
    const exhausted = error as RoutesExhaustedError;
    expect(exhausted.attempts.filter((attempt) => attempt.outcome === "failed")).toHaveLength(2);
    expect(tertiary.completionRequests).toHaveLength(0);
  });

  it("shares a custom quota scope across related routes", async () => {
    const primary = fakeTransport({ completions: [{ error: new KerfError("rate_limited") }] });
    const secondary = fakeTransport({ completions: [{ text: "unused" }] });
    const router = createRouter({
      providers: [
        providerFor("primary", primary, { quotaScope: () => "shared" }),
        providerFor("secondary", secondary, { quotaScope: () => "shared" }),
      ],
    });

    const error = await capture(router.complete(REQUEST));

    expect(error).toBeInstanceOf(RoutesExhaustedError);
    const exhausted = error as RoutesExhaustedError;
    expect(secondary.completionRequests).toHaveLength(0);
    expect(exhausted.attempts).toContainEqual({
      route: { provider: "secondary", model: "secondary-default" },
      outcome: "skipped",
      reason: "cooldown",
    });
  });

  it("emits cooldown-store-error and keeps process-local cooldown protection", async () => {
    const primary = fakeTransport({ completions: [{ error: new KerfError("rate_limited") }] });
    const secondary = fakeTransport({ completions: [{ text: "secondary-ok" }, { text: "secondary-ok" }] });
    const events: RouterEvent[] = [];
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
      cooldowns: failingStore(),
      hooks: { onEvent: (event) => events.push(event) },
    });

    const first = await router.complete(REQUEST);
    const second = await router.complete(REQUEST);

    expect(first.route.provider).toBe("secondary");
    expect(second.route.provider).toBe("secondary");
    expect(primary.completionRequests).toHaveLength(1);
    expect(secondary.completionRequests).toHaveLength(2);
    expect(events.some((event) => event.type === "cooldown-store-error")).toBe(true);
  });

  it("applies header precedence and strips reserved request headers", async () => {
    const primary = fakeTransport({ completions: [{ text: "ok" }] });
    const router = createRouter({
      providers: [
        providerFor("primary", primary, {
          headers: { "x-default": "provider", "x-provider": "provider" },
        }),
      ],
      headers: { "x-default": "router", "x-router": "router" },
    });

    await router.complete({
      ...REQUEST,
      headers: {
        "x-default": "request",
        "x-request": "request",
        authorization: "Bearer request-evil",
        "x-api-key": "request-evil",
      },
    });

    const headers = primary.completionRequests[0]?.headers;
    expect(headers).toMatchObject({
      "x-default": "request",
      "x-provider": "provider",
      "x-request": "request",
      "x-router": "router",
    });
    expect(headers?.authorization).toBeUndefined();
    expect(headers?.["x-api-key"]).toBeUndefined();
  });

  it("never carries auth or session headers across fallback attempts", async () => {
    const recording = createRecordingFetch([
      {
        status: 429,
        headers: { "retry-after": "1" },
        json: { error: { message: "slow down", type: "rate_limit_error" } },
      },
    ]);
    const secondary = fakeTransport({ completions: [{ text: "secondary-ok" }] });
    const router = createRouter({
      providers: [
        openai({
          id: "primary",
          defaultModel: "gpt-test",
          apiKey: "primary-secret",
          fetch: recording.fetch,
        }),
        providerFor("secondary", secondary),
      ],
    });

    const completion = await router.complete({
      ...REQUEST,
      headers: { authorization: "Bearer request-evil", "x-opencode-session": "request-session" },
    });

    expect(completion.route.provider).toBe("secondary");
    expect(recording.requests[0]?.headers["authorization"]).toBe("Bearer primary-secret");
    expect(recording.requests[0]?.headers["authorization"]).not.toContain("request-evil");

    const fallbackHeaders = secondary.completionRequests[0]?.headers;
    expect(fallbackHeaders?.authorization).toBeUndefined();
    expect(fallbackHeaders?.["x-api-key"]).toBeUndefined();
    expect(fallbackHeaders?.["x-opencode-session"]).toBeUndefined();
    expect(JSON.stringify(fallbackHeaders)).not.toContain("primary-secret");
  });

  it("does not write a cooldown or emit cooldown-set when cooldown duration is zero", async () => {
    const primary = fakeTransport({
      completions: [
        { error: new KerfError("rate_limited", { retryAfterMs: 0 }) },
        { error: new KerfError("provider_unavailable") },
      ],
    });
    const secondary = fakeTransport({
      completions: [{ text: "secondary-1" }, { text: "secondary-2" }],
    });
    const baseStore = memoryCooldownStore();
    const setSpy = vi.fn(baseStore.set);
    const spyStore: CooldownStore = {
      get: baseStore.get,
      set: setSpy,
      list: baseStore.list,
    };
    const events: RouterEvent[] = [];
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
      cooldowns: spyStore,
      policy: { defaultCooldownMs: 0 },
      hooks: { onEvent: (event) => events.push(event) },
    });

    const first = await router.complete(REQUEST);
    const second = await router.complete(REQUEST);

    expect(first.text).toBe("secondary-1");
    expect(second.text).toBe("secondary-2");
    expect(setSpy).not.toHaveBeenCalled();
    expect(events.some((event) => event.type === "cooldown-set")).toBe(false);
  });

  it("does not fall back when fallback is false with no provider or model override", async () => {
    const primary = fakeTransport({ completions: [{ error: new KerfError("rate_limited") }] });
    const secondary = fakeTransport({ completions: [{ text: "unused" }] });
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
    });

    const error = await capture(router.complete({ ...REQUEST, fallback: false }));

    expect(error).toBeInstanceOf(RoutesExhaustedError);
    expect(primary.completionRequests).toHaveLength(1);
    expect(secondary.completionRequests).toHaveLength(0);
  });

  it("throws auth without falling back when primary is unconfigured and fallback is false", async () => {
    const secondary = fakeTransport({ completions: [{ text: "unused" }] });
    const router = createRouter({
      providers: [
        openai({ id: "cloud", defaultModel: "gpt-test" }),
        providerFor("secondary", secondary),
      ],
    });

    const error = await capture(router.complete({ ...REQUEST, fallback: false }));

    expect(error).toBeInstanceOf(KerfError);
    expect((error as KerfError).code).toBe("auth");
    expect(secondary.completionRequests).toHaveLength(0);
  });
});
