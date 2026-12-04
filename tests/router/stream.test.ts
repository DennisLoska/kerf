import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createRouter,
  custom,
  KerfError,
  memoryCooldownStore,
  ModelNotAllowedError,
  RoutesExhaustedError,
} from "../../src/index.js";
import type { ModelMatcher, StreamEvent, Transport } from "../../src/types.js";
import { fakeTransport } from "../helpers/fake-transport.js";

const REQUEST = { messages: [{ role: "user" as const, content: "hello" }] };

const CREDENTIAL_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "OPENCODE_API_KEY",
] as const;

const savedEnv = new Map<string, string | undefined>();

function providerFor(
  id: string,
  transport: Transport,
  options: { allow?: readonly ModelMatcher[] } = {},
): ReturnType<typeof custom> {
  return custom({
    id,
    defaultModel: `${id}-default`,
    transport,
    ...(options.allow !== undefined ? { allow: options.allow } : {}),
  });
}

async function collect(iterable: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
}

async function capture(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }

  throw new Error("expected the stream to reject");
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) {
      return;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 1);
    });
  }

  throw new Error("condition was not satisfied in time");
}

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

describe("router.stream", () => {
  it("falls back on rate_limited before the first caller-visible event", async () => {
    const primary = fakeTransport({
      streamScripts: [{ error: new KerfError("rate_limited") }],
    });
    const secondary = fakeTransport({
      streamScripts: [
        [
          { type: "start" },
          { type: "text-delta", text: "hello" },
          { type: "finish", reason: "stop" },
        ],
      ],
    });
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
    });

    const events = await collect(router.stream(REQUEST));

    expect(events.map((event) => event.type)).toEqual(["start", "text-delta", "finish"]);
    expect(events[0]).toEqual({
      type: "start",
      route: { provider: "secondary", model: "secondary-default" },
    });
    expect(events[2]).toEqual({
      type: "finish",
      route: { provider: "secondary", model: "secondary-default" },
      reason: "stop",
    });
    expect(events.filter((event) => event.type === "start")).toHaveLength(1);
    expect(events.filter((event) => event.type === "finish")).toHaveLength(1);
    expect(primary.streamRequests).toHaveLength(1);
    expect(secondary.streamRequests).toHaveLength(1);
  });

  it("falls back on provider_unavailable before the first caller-visible event", async () => {
    const primary = fakeTransport({
      streamScripts: [{ error: new KerfError("provider_unavailable") }],
    });
    const secondary = fakeTransport({
      streamScripts: [[{ type: "start" }, { type: "text-delta", text: "ok" }, { type: "finish" }]],
    });
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
    });

    const events = await collect(router.stream(REQUEST));

    expect(events[0]?.type).toBe("start");
    expect(events.filter((event) => event.type === "start")).toHaveLength(1);
    expect(events.filter((event) => event.type === "finish")).toHaveLength(1);
    expect(primary.streamRequests).toHaveLength(1);
    expect(secondary.streamRequests).toHaveLength(1);
  });

  it.each([
    ["start", [{ type: "start" }] as const],
    ["text-delta", [{ type: "text-delta", text: "partial" }] as const],
    ["reasoning-delta", [{ type: "reasoning-delta", text: "thinking" }] as const],
    ["reasoning-activity", [{ type: "reasoning-activity", active: true }] as const],
    [
      "tool-call-delta",
      [{ type: "tool-call-delta", index: 0, name: "lookup", argumentsDelta: "{" }] as const,
    ],
    ["tool-call", [{ type: "tool-call", toolCall: { id: "call_1", name: "lookup", arguments: "{}" } }] as const],
  ] as const)("terminates without fallback after emitting %s", async (type, prefix) => {
    const primary = fakeTransport({
      streamScripts: [[...prefix, { type: "throw", error: new KerfError("rate_limited") }]],
    });
    const secondary = fakeTransport({
      streamScripts: [[{ type: "start" }, { type: "text-delta", text: "unused" }, { type: "finish" }]],
    });
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
    });

    const iterator = router.stream(REQUEST)[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.value?.type).toBe(type);

    const error = await capture(iterator.next());
    expect(error).toBeInstanceOf(KerfError);
    expect((error as KerfError).code).toBe("rate_limited");
    expect(secondary.streamRequests).toHaveLength(0);
  });

  it("aborts the active transport signal and closes its iterator when the consumer breaks", async () => {
    const transport = fakeTransport({
      streamScripts: [
        [
          { type: "start" },
          { type: "text-delta", text: "first" },
          { type: "text-delta", text: "second" },
          { type: "finish" },
        ],
      ],
    });
    const router = createRouter({ providers: [providerFor("primary", transport)] });

    for await (const event of router.stream(REQUEST)) {
      if (event.type === "text-delta") {
        break;
      }
    }

    await waitFor(() => transport.streams[0]?.closed === true);
    expect(transport.streamRequests[0]?.signal.aborted).toBe(true);
  });

  it("enforces allowlists before any transport call", async () => {
    const transport = fakeTransport({
      streamScripts: [[{ type: "start" }, { type: "finish" }]],
    });
    const router = createRouter({
      providers: [providerFor("primary", transport, { allow: ["primary-*"] })],
    });

    const error = await capture(
      collect(router.stream({ ...REQUEST, provider: "primary", model: "forbidden" })),
    );

    expect(error).toBeInstanceOf(ModelNotAllowedError);
    expect(transport.streamRequests).toHaveLength(0);
  });

  it("skips a provider with an active cooldown", async () => {
    const primary = fakeTransport({
      streamScripts: [[{ type: "start" }, { type: "finish" }]],
    });
    const secondary = fakeTransport({
      streamScripts: [[{ type: "start" }, { type: "finish" }]],
    });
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

    const events = await collect(router.stream(REQUEST));

    expect(events[0]).toEqual({
      type: "start",
      route: { provider: "secondary", model: "secondary-default" },
    });
    expect(primary.streamRequests).toHaveLength(0);
    expect(secondary.streamRequests).toHaveLength(1);
  });

  it("honors maxAttempts across pre-output fallbacks", async () => {
    const primary = fakeTransport({
      streamScripts: [{ error: new KerfError("rate_limited") }],
    });
    const secondary = fakeTransport({
      streamScripts: [[{ type: "start" }, { type: "finish" }]],
    });
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
      policy: { maxAttempts: 1 },
    });

    const error = await capture(collect(router.stream(REQUEST)));

    expect(error).toBeInstanceOf(RoutesExhaustedError);
    expect((error as RoutesExhaustedError).code).toBe("routes_exhausted");
    expect(secondary.streamRequests).toHaveLength(0);
  });

  it("throws KerfError('aborted') on in-flight caller abort during streaming", async () => {
    vi.useFakeTimers();
    try {
      const caller = new AbortController();
      let capturedSignal: AbortSignal | undefined;
      const primary: Transport = {
        async complete() {
          throw new Error("unexpected complete");
        },
        async *stream(request) {
          capturedSignal = request.signal;
          yield { type: "start", route: request.route };
          yield { type: "text-delta", text: "partial" };
          await new Promise<void>(() => {});
        },
      };
      const secondary = fakeTransport({
        streamScripts: [[{ type: "start" }, { type: "finish" }]],
      });
      const router = createRouter({
        providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
        timeoutMs: 5_000,
      });

      const iterator = router.stream({ ...REQUEST, signal: caller.signal })[Symbol.asyncIterator]();
      expect((await iterator.next()).value).toMatchObject({ type: "start" });
      expect((await iterator.next()).value).toMatchObject({ type: "text-delta", text: "partial" });

      const pendingNext = iterator.next();
      const rejection = expect(pendingNext).rejects.toMatchObject({
        code: "aborted",
        route: { provider: "primary", model: "primary-default" },
      });

      caller.abort();
      await rejection;

      expect(capturedSignal?.aborted).toBe(true);
      expect(secondary.streamRequests).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws KerfError('timeout') when the global deadline expires during streaming", async () => {
    vi.useFakeTimers();
    try {
      let capturedSignal: AbortSignal | undefined;
      const primary: Transport = {
        async complete() {
          throw new Error("unexpected complete");
        },
        async *stream(request) {
          capturedSignal = request.signal;
          yield { type: "start", route: request.route };
          await new Promise<void>(() => {});
        },
      };
      const secondary = fakeTransport({
        streamScripts: [[{ type: "start" }, { type: "finish" }]],
      });
      const router = createRouter({
        providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
        timeoutMs: 30,
      });

      const iterator = router.stream(REQUEST)[Symbol.asyncIterator]();
      expect((await iterator.next()).value).toMatchObject({ type: "start" });

      const pendingNext = iterator.next();
      const rejection = expect(pendingNext).rejects.toMatchObject({
        code: "timeout",
        route: { provider: "primary", model: "primary-default" },
      });

      await vi.advanceTimersByTimeAsync(30);
      await rejection;

      expect(capturedSignal?.aborted).toBe(true);
      expect(secondary.streamRequests).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
