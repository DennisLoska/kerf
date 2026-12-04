import { describe, expect, it, vi } from "vitest";

import { createRouter, custom, KerfError } from "../src/index.js";
import type { ModelDefinition, Transport } from "../src/types.js";
import { fakeTransport } from "./helpers/fake-transport.js";

function providerFor(
  id: string,
  transport: Transport,
  options: {
    defaultModel?: string;
    allow?: readonly string[];
    models?: readonly ModelDefinition[];
    timeoutMs?: number;
  } = {},
): ReturnType<typeof custom> {
  return custom({
    id,
    defaultModel: options.defaultModel ?? `${id}-default`,
    transport,
    ...(options.allow !== undefined ? { allow: options.allow } : {}),
    ...(options.models !== undefined ? { models: options.models } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
}

async function capture(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }

  throw new Error("expected listModels to reject");
}

describe("router.listModels", () => {
  it("merges configured models and defaults offline with provider and allowed flags", async () => {
    const alpha = fakeTransport({
      supportsListModels: true,
      listings: [[{ id: "ignored-discovered" }]],
    });
    const beta = fakeTransport();
    const router = createRouter({
      providers: [
        providerFor("alpha", alpha, {
          allow: ["alpha-*"],
          models: [{ id: "alpha-a", name: "Alpha A" }, { id: "other-model" }],
        }),
        providerFor("beta", beta, { models: [{ id: "beta-a" }] }),
      ],
    });

    const catalog = await router.listModels();

    expect(catalog.models).toHaveLength(5);
    expect(alpha.listingRequests).toHaveLength(0);
    expect(beta.listingRequests).toHaveLength(0);

    const alphaDefault = catalog.models.find(
      (model) => model.provider === "alpha" && model.id === "alpha-default",
    );
    expect(alphaDefault).toMatchObject({ provider: "alpha", allowed: true });

    const alphaA = catalog.models.find((model) => model.id === "alpha-a");
    expect(alphaA).toMatchObject({ provider: "alpha", name: "Alpha A", allowed: true });

    const other = catalog.models.find((model) => model.id === "other-model");
    expect(other).toMatchObject({ provider: "alpha", allowed: false });

    const betaDefault = catalog.models.find(
      (model) => model.provider === "beta" && model.id === "beta-default",
    );
    expect(betaDefault).toMatchObject({ provider: "beta", allowed: true });

    expect(catalog.models.find((model) => model.id === "beta-a")).toMatchObject({
      provider: "beta",
      allowed: true,
    });
  });

  it("keeps duplicate model IDs on distinct providers distinct", async () => {
    const router = createRouter({
      providers: [
        providerFor("alpha", fakeTransport(), {
          defaultModel: "shared",
          models: [{ id: "shared" }],
        }),
        providerFor("beta", fakeTransport(), {
          defaultModel: "shared",
          models: [{ id: "shared" }],
        }),
      ],
    });

    const catalog = await router.listModels();

    const shared = catalog.models
      .filter((model) => model.id === "shared")
      .map((model) => model.provider)
      .sort();

    expect(shared).toEqual(["alpha", "beta"]);
  });

  it("refreshes only providers with a listing capability and retains configured metadata", async () => {
    const alpha = fakeTransport({
      listings: [[{ id: "alpha-a" }, { id: "alpha-discovered", name: "Discovered" }]],
    });
    const beta = fakeTransport();
    const gamma = fakeTransport({
      listings: [{ error: new Error("listing failed") }],
    });
    const router = createRouter({
      providers: [
        providerFor("alpha", alpha, {
          allow: ["alpha-*"],
          models: [
            {
              id: "alpha-a",
              name: "Configured A",
              capabilities: { tools: true },
            },
          ],
        }),
        providerFor("beta", beta, { models: [{ id: "beta-configured" }] }),
        providerFor("gamma", gamma, { models: [{ id: "gamma-configured" }] }),
      ],
    });

    const catalog = await router.listModels({ refresh: true });

    expect(alpha.listingRequests).toHaveLength(1);
    expect(beta.listingRequests).toHaveLength(0);
    expect(gamma.listingRequests).toHaveLength(1);

    expect(catalog.models.find((model) => model.id === "alpha-a")).toMatchObject({
      provider: "alpha",
      name: "Configured A",
      capabilities: { tools: true },
    });

    expect(catalog.models.find((model) => model.id === "alpha-discovered")).toMatchObject({
      provider: "alpha",
      name: "Discovered",
      allowed: true,
    });

    expect(catalog.models.find((model) => model.id === "beta-configured")).toMatchObject({
      provider: "beta",
    });

    expect(catalog.models.find((model) => model.id === "gamma-configured")).toMatchObject({
      provider: "gamma",
    });
  });

  it("filters the catalog by provider", async () => {
    const router = createRouter({
      providers: [
        providerFor("alpha", fakeTransport(), { models: [{ id: "alpha-only" }] }),
        providerFor("beta", fakeTransport(), { models: [{ id: "beta-only" }] }),
      ],
    });

    const catalog = await router.listModels({ provider: "beta" });

    expect(catalog.models.length).toBeGreaterThan(0);
    expect(catalog.models.every((model) => model.provider === "beta")).toBe(true);
    expect(catalog.models.some((model) => model.id === "beta-only")).toBe(true);
    expect(catalog.models.some((model) => model.id === "alpha-only")).toBe(false);
  });

  it("honors a caller abort signal", async () => {
    const alpha = fakeTransport({ listings: [[{ id: "alpha-discovered" }]] });
    const router = createRouter({ providers: [providerFor("alpha", alpha)] });
    const caller = new AbortController();
    caller.abort();

    const error = await capture(router.listModels({ refresh: true, signal: caller.signal }));

    expect(error).toBeInstanceOf(KerfError);
    expect((error as KerfError).code).toBe("aborted");
    expect(alpha.listingRequests).toHaveLength(0);
  });

  it("aborts an in-flight refresh when the caller signal fires", async () => {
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
        async listModels({ signal }) {
          capturedSignal = signal;
          startedResolve();
          return new Promise(() => {});
        },
      };
      const router = createRouter({ providers: [providerFor("alpha", alpha)] });

      const pending = router.listModels({ refresh: true, signal: caller.signal, timeoutMs: 5_000 });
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

  it("times out an in-flight refresh when timeoutMs expires", async () => {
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
        async listModels({ signal }) {
          capturedSignal = signal;
          return new Promise(() => {});
        },
      };
      const router = createRouter({ providers: [providerFor("alpha", alpha)] });

      const pending = router.listModels({ refresh: true, timeoutMs: 30 });
      const rejection = expect(pending).rejects.toMatchObject({ code: "timeout" });

      await vi.advanceTimersByTimeAsync(30);
      await rejection;

      expect(capturedSignal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("discards stale discovered models when listModels spins past the provider deadline", async () => {
    const alpha: Transport = {
      async complete() {
        throw new Error("unexpected complete");
      },
      stream() {
        throw new Error("unexpected stream");
      },
      async listModels() {
        const end = performance.now() + 30;
        while (performance.now() < end) {
          // Spin synchronously past the provider timeout without yielding to timers.
        }
        return [{ id: "alpha-stale" }];
      },
    };
    const router = createRouter({
      providers: [
        providerFor("alpha", alpha, {
          timeoutMs: 15,
          models: [{ id: "alpha-configured" }],
        }),
      ],
    });

    const catalog = await router.listModels({ refresh: true, timeoutMs: 5_000 });

    expect(catalog.models.some((model) => model.id === "alpha-stale")).toBe(false);
    expect(catalog.models.some((model) => model.id === "alpha-configured")).toBe(true);
    expect(catalog.models.some((model) => model.id === "alpha-default")).toBe(true);
  });

  it("throws aborted if caller signal aborts synchronously during listModels before it resolves", async () => {
    const caller = new AbortController();
    const alpha: Transport = {
      async complete() {
        throw new Error("unexpected complete");
      },
      stream() {
        throw new Error("unexpected stream");
      },
      async listModels() {
        caller.abort();
        return [{ id: "alpha-stale" }];
      },
    };
    const router = createRouter({ providers: [providerFor("alpha", alpha)] });

    const error = await capture(
      router.listModels({ refresh: true, signal: caller.signal, timeoutMs: 5_000 }),
    );

    expect(error).toBeInstanceOf(KerfError);
    expect((error as KerfError).code).toBe("aborted");
  });
});
