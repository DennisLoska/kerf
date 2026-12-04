import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createRouter,
  custom,
  KerfError,
  memoryCooldownStore,
  openai,
} from "../src/index.js";
import type { Route, Transport } from "../src/types.js";
import { fakeTransport } from "./helpers/fake-transport.js";
import { createRecordingFetch } from "./helpers/fetch.js";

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
});

function providerFor(
  id: string,
  transport: Transport,
  options: { timeoutMs?: number; quotaScope?: (route: Route) => string } = {},
): ReturnType<typeof custom> {
  return custom({
    id,
    defaultModel: `${id}-default`,
    transport,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.quotaScope !== undefined ? { quotaScope: options.quotaScope } : {}),
  });
}

async function capture(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }

  throw new Error("expected status to reject");
}

describe("router.status", () => {
  it("reports configured providers, defaults, and cooldowns offline without probing", async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error("status must not perform network requests offline");
    });
    const alpha = fakeTransport({ supportsProbe: true, probes: ["ready"] });
    const cooldowns = memoryCooldownStore();
    await cooldowns.set({
      key: "alpha",
      provider: "alpha",
      until: Date.now() + 60_000,
      reason: "rate_limited",
    });
    const router = createRouter({
      providers: [
        providerFor("alpha", alpha),
        openai({ id: "cloud", defaultModel: "gpt-test", fetch: fetchSpy }),
      ],
      cooldowns,
    });

    const status = await router.status();

    const alphaStatus = status.providers.find((entry) => entry.provider === "alpha");
    expect(alphaStatus).toMatchObject({
      provider: "alpha",
      configured: true,
      defaultModel: "alpha-default",
      health: "unknown",
    });
    expect(alphaStatus?.cooldowns).toHaveLength(1);
    expect(alphaStatus?.cooldowns[0]?.provider).toBe("alpha");

    const cloudStatus = status.providers.find((entry) => entry.provider === "cloud");
    expect(cloudStatus).toMatchObject({
      provider: "cloud",
      configured: false,
      defaultModel: "gpt-test",
      health: "unknown",
    });
    expect(cloudStatus?.cooldowns).toEqual([]);

    expect(alpha.probeRequests).toHaveLength(0);
    expect(alpha.completionRequests).toHaveLength(0);
    expect(alpha.streamRequests).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("probes only configured providers that implement probe", async () => {
    const ready = fakeTransport({ probes: ["ready"] });
    const unreachable = fakeTransport({ probes: ["unreachable"] });
    const withoutProbe = fakeTransport();
    const unknown = fakeTransport({ probes: ["unknown"] });
    const fetchSpy = vi.fn(async () => {
      throw new Error("unconfigured providers must not be probed");
    });
    const router = createRouter({
      providers: [
        providerFor("ready", ready),
        providerFor("unreachable", unreachable),
        providerFor("without-probe", withoutProbe),
        providerFor("unknown", unknown),
        openai({ id: "cloud", defaultModel: "gpt-test", fetch: fetchSpy }),
      ],
    });

    const status = await router.status({ probe: true });

    const health = new Map(
      status.providers.map((entry) => [entry.provider, entry.health] as const),
    );
    expect(health.get("ready")).toBe("ready");
    expect(health.get("unreachable")).toBe("unreachable");
    expect(health.get("without-probe")).toBe("unknown");
    expect(health.get("unknown")).toBe("unknown");
    expect(health.get("cloud")).toBe("unknown");

    expect(ready.probeRequests).toHaveLength(1);
    expect(unreachable.probeRequests).toHaveLength(1);
    expect(withoutProbe.probeRequests).toHaveLength(0);
    expect(unknown.probeRequests).toHaveLength(1);
    expect(fetchSpy).not.toHaveBeenCalled();

    for (const transport of [ready, unreachable, withoutProbe, unknown]) {
      expect(transport.completionRequests).toHaveLength(0);
      expect(transport.streamRequests).toHaveLength(0);
    }
  });

  it("honors a caller abort signal", async () => {
    const alpha = fakeTransport({ probes: ["ready"] });
    const router = createRouter({ providers: [providerFor("alpha", alpha)] });
    const caller = new AbortController();
    caller.abort();

    const error = await capture(router.status({ probe: true, signal: caller.signal }));

    expect(error).toBeInstanceOf(KerfError);
    expect((error as KerfError).code).toBe("aborted");
    expect(alpha.probeRequests).toHaveLength(0);
  });

  it("aborts an in-flight probe when the caller signal fires", async () => {
    vi.useFakeTimers();
    try {
      const caller = new AbortController();
      let capturedSignal: AbortSignal | undefined;
      let startedResolve!: () => void;
      const started = new Promise<void>((resolve) => {
        startedResolve = resolve;
      });
      const alpha: Transport = {
        async complete() {
          throw new Error("unexpected complete");
        },
        stream() {
          throw new Error("unexpected stream");
        },
        async probe({ signal }) {
          capturedSignal = signal;
          startedResolve();
          return new Promise(() => {});
        },
      };
      const router = createRouter({ providers: [providerFor("alpha", alpha)] });

      const pending = router.status({ probe: true, signal: caller.signal, timeoutMs: 5_000 });
      const rejection = expect(pending).rejects.toMatchObject({ code: "aborted" });

      await started;
      caller.abort();
      await rejection;

      expect(capturedSignal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("times out an in-flight probe when timeoutMs expires", async () => {
    vi.useFakeTimers();
    try {
      let capturedSignal: AbortSignal | undefined;
      const alpha: Transport = {
        async complete() {
          throw new Error("unexpected complete");
        },
        stream() {
          throw new Error("unexpected stream");
        },
        async probe({ signal }) {
          capturedSignal = signal;
          return new Promise(() => {});
        },
      };
      const router = createRouter({ providers: [providerFor("alpha", alpha)] });

      const pending = router.status({ probe: true, timeoutMs: 30 });
      const rejection = expect(pending).rejects.toMatchObject({ code: "timeout" });

      await vi.advanceTimersByTimeAsync(30);
      await rejection;

      expect(capturedSignal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports unreachable when probe spins past the provider deadline before returning ready", async () => {
    const alpha: Transport = {
      async complete() {
        throw new Error("unexpected complete");
      },
      stream() {
        throw new Error("unexpected stream");
      },
      async probe() {
        const end = performance.now() + 30;
        while (performance.now() < end) {
          // Spin synchronously past the provider timeout without yielding to timers.
        }
        return "ready";
      },
    };
    const router = createRouter({
      providers: [providerFor("alpha", alpha, { timeoutMs: 15 })],
    });

    const status = await router.status({ probe: true, timeoutMs: 5_000 });

    expect(status.providers[0]?.health).toBe("unreachable");
  });

  it("throws aborted if caller signal aborts synchronously during probe before it resolves", async () => {
    const caller = new AbortController();
    const alpha: Transport = {
      async complete() {
        throw new Error("unexpected complete");
      },
      stream() {
        throw new Error("unexpected stream");
      },
      async probe() {
        caller.abort();
        return "ready";
      },
    };
    const router = createRouter({ providers: [providerFor("alpha", alpha)] });

    const error = await capture(
      router.status({ probe: true, signal: caller.signal, timeoutMs: 5_000 }),
    );

    expect(error).toBeInstanceOf(KerfError);
    expect((error as KerfError).code).toBe("aborted");
  });

  it("sends merged router and provider headers when probing providers", async () => {
    const recording = createRecordingFetch([
      { json: { object: "list", data: [{ id: "gpt-4.1" }] } },
    ]);
    const router = createRouter({
      headers: { "x-router": "from-router", "x-shared": "router" },
      providers: [
        openai({
          apiKey: "oai-key",
          defaultModel: "gpt-4.1",
          headers: { "x-shared": "provider", "x-provider": "from-provider" },
          fetch: recording.fetch,
        }),
      ],
    });

    const status = await router.status({ probe: true });

    expect(status.providers[0]?.health).toBe("ready");
    expect(recording.requests).toHaveLength(1);
    expect(recording.requests[0]?.headers["x-router"]).toBe("from-router");
    expect(recording.requests[0]?.headers["x-shared"]).toBe("provider");
    expect(recording.requests[0]?.headers["x-provider"]).toBe("from-provider");
    recording.assertExhausted();
  });

  it("falls back to router timeoutMs when options.timeoutMs is explicitly undefined", async () => {
    vi.useFakeTimers();
    try {
      let capturedSignal: AbortSignal | undefined;
      const alpha: Transport = {
        async complete() {
          throw new Error("unexpected complete");
        },
        stream() {
          throw new Error("unexpected stream");
        },
        async probe({ signal }) {
          capturedSignal = signal;
          return new Promise(() => {});
        },
      };
      const router = createRouter({
        providers: [providerFor("alpha", alpha)],
        timeoutMs: 30,
      });

      const pending = router.status({ probe: true, timeoutMs: undefined });
      const rejection = expect(pending).rejects.toMatchObject({ code: "timeout" });

      await vi.advanceTimersByTimeAsync(30);
      await rejection;

      expect(capturedSignal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports active cooldowns shared via a custom quotaScope across all sharing providers", async () => {
    const sharedScope = (): string => "shared-bucket";
    const cooldowns = memoryCooldownStore();
    const until = Date.now() + 60_000;
    await cooldowns.set({
      key: "shared-bucket",
      provider: "primary",
      until,
      reason: "rate_limited",
    });
    const router = createRouter({
      providers: [
        providerFor("primary", fakeTransport(), { quotaScope: sharedScope }),
        providerFor("secondary", fakeTransport(), { quotaScope: sharedScope }),
        providerFor("other", fakeTransport()),
      ],
      cooldowns,
    });

    const status = await router.status();

    const primaryStatus = status.providers.find((entry) => entry.provider === "primary");
    const secondaryStatus = status.providers.find((entry) => entry.provider === "secondary");
    const otherStatus = status.providers.find((entry) => entry.provider === "other");

    expect(primaryStatus?.cooldowns).toEqual([
      { key: "shared-bucket", provider: "primary", until, reason: "rate_limited" },
    ]);
    expect(secondaryStatus?.cooldowns).toEqual([
      { key: "shared-bucket", provider: "primary", until, reason: "rate_limited" },
    ]);
    expect(otherStatus?.cooldowns).toEqual([]);
  });
});
