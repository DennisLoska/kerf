import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  anthropic,
  createRouter,
  custom,
  KerfError,
  memoryCooldownStore,
  ModelNotAllowedError,
  openai,
  RoutesExhaustedError,
} from "../../src/index.js";
import type { ModelMatcher, RouterEvent, StreamEvent, Transport } from "../../src/types.js";
import { fakeTransport } from "../helpers/fake-transport.js";
import { createRecordingFetch, sseData } from "../helpers/fetch.js";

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

  it.each([
    { errorType: "overloaded_error", label: "overloaded_error" },
    { errorType: "rate_limit_error", label: "rate_limit_error" },
  ])(
    "falls back seamlessly when Anthropic HTTP 200 stream emits $label as its first SSE frame",
    async ({ errorType }) => {
      const recording = createRecordingFetch([
        {
          sse: [
            `event: error\ndata: ${JSON.stringify({
              type: "error",
              error: { type: errorType, message: "transient sse error" },
            })}\n\n`,
          ],
        },
        {
          sse: [
            sseData({
              id: "chatcmpl-fallback",
              object: "chat.completion.chunk",
              created: 1,
              model: "gpt-4.1",
              choices: [{ index: 0, delta: { role: "assistant", content: "from fallback" }, finish_reason: null }],
            }),
            sseData({
              id: "chatcmpl-fallback",
              object: "chat.completion.chunk",
              created: 1,
              model: "gpt-4.1",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            }),
            sseData("[DONE]"),
          ],
        },
      ]);

      const router = createRouter({
        providers: [
          anthropic({
            apiKey: "ant-key",
            defaultModel: "claude-sonnet-5-5",
            fetch: recording.fetch,
          }),
          openai({
            apiKey: "oai-key",
            defaultModel: "gpt-4.1",
            fetch: recording.fetch,
          }),
        ],
      });

      const events = await collect(router.stream(REQUEST));

      expect(events.filter((event) => event.type === "start")).toEqual([
        { type: "start", route: { provider: "openai", model: "gpt-4.1" } },
      ]);
      expect(
        events
          .flatMap((event) => (event.type === "text-delta" ? [event.text] : []))
          .join(""),
      ).toBe("from fallback");
      expect(events.filter((event) => event.type === "finish")).toEqual([
        {
          type: "finish",
          route: { provider: "openai", model: "gpt-4.1" },
          reason: "stop",
        },
      ]);
      expect(recording.requests).toHaveLength(2);
      recording.assertExhausted();
    },
  );

  it("falls back seamlessly when Anthropic emits message_start, ping, then overloaded_error before any content", async () => {
    const recording = createRecordingFetch([
      {
        sse: [
          `event: message_start\ndata: ${JSON.stringify({
            type: "message_start",
            message: {
              id: "msg_overloaded",
              type: "message",
              role: "assistant",
              model: "claude-sonnet-5-5",
              content: [],
              stop_reason: null,
              usage: { input_tokens: 10 },
            },
          })}\n\n`,
          `event: ping\ndata: ${JSON.stringify({ type: "ping" })}\n\n`,
          `event: error\ndata: ${JSON.stringify({
            type: "error",
            error: { type: "overloaded_error", message: "overloaded" },
          })}\n\n`,
        ],
      },
      {
        sse: [
          sseData({
            id: "chatcmpl-fallback",
            object: "chat.completion.chunk",
            created: 1,
            model: "gpt-4.1",
            choices: [{ index: 0, delta: { role: "assistant", content: "from fallback" }, finish_reason: null }],
          }),
          sseData({
            id: "chatcmpl-fallback",
            object: "chat.completion.chunk",
            created: 1,
            model: "gpt-4.1",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          }),
          sseData("[DONE]"),
        ],
      },
    ]);

    const router = createRouter({
      providers: [
        anthropic({
          apiKey: "ant-key",
          defaultModel: "claude-sonnet-5-5",
          fetch: recording.fetch,
        }),
        openai({
          apiKey: "oai-key",
          defaultModel: "gpt-4.1",
          fetch: recording.fetch,
        }),
      ],
    });

    const events = await collect(router.stream(REQUEST));

    expect(events.filter((event) => event.type === "start")).toEqual([
      { type: "start", route: { provider: "openai", model: "gpt-4.1" } },
    ]);
    expect(
      events
        .flatMap((event) => (event.type === "text-delta" ? [event.text] : []))
        .join(""),
    ).toBe("from fallback");
    expect(events.filter((event) => event.type === "finish")).toEqual([
      {
        type: "finish",
        route: { provider: "openai", model: "gpt-4.1" },
        reason: "stop",
      },
    ]);
    expect(recording.requests).toHaveLength(2);
    recording.assertExhausted();
  });

  it("falls back seamlessly when OpenAI HTTP 200 stream disconnects before its first chunk", async () => {
    const fallbackRecording = createRecordingFetch([
      {
        sse: [
          sseData({
            id: "chatcmpl-backup",
            object: "chat.completion.chunk",
            created: 1,
            model: "gpt-4.1",
            choices: [{ index: 0, delta: { content: "recovered" }, finish_reason: "stop" }],
          }),
          sseData("[DONE]"),
        ],
      },
    ]);

    const disconnectFetch: typeof globalThis.fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            const cause = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
            controller.error(new TypeError("terminated", { cause }));
          },
        }),
        {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        },
      );

    const router = createRouter({
      providers: [
        openai({
          id: "openai-primary",
          apiKey: "oai-key-1",
          defaultModel: "gpt-4.1",
          fetch: disconnectFetch,
        }),
        openai({
          id: "openai-backup",
          apiKey: "oai-key-2",
          defaultModel: "gpt-4.1",
          fetch: fallbackRecording.fetch,
        }),
      ],
    });

    const events = await collect(router.stream(REQUEST));

    expect(events.filter((event) => event.type === "start")).toEqual([
      { type: "start", route: { provider: "openai-backup", model: "gpt-4.1" } },
    ]);
    expect(
      events
        .flatMap((event) => (event.type === "text-delta" ? [event.text] : []))
        .join(""),
    ).toBe("recovered");
    fallbackRecording.assertExhausted();
  });

  it("disposes deadlines upon finish so slow consumers draining after finish do not time out", async () => {
    vi.useFakeTimers();
    try {
      let returned = false;
      const events: RouterEvent[] = [];
      const primary: Transport = {
        async complete() {
          throw new Error("unexpected complete");
        },
        stream(request) {
          const items: StreamEvent[] = [
            { type: "start", route: request.route },
            { type: "text-delta", text: "done" },
            { type: "finish", route: request.route, reason: "stop" },
          ];
          let index = 0;
          return {
            [Symbol.asyncIterator]() {
              return {
                async next() {
                  if (index < items.length) {
                    return { value: items[index++]!, done: false };
                  }
                  return { value: undefined, done: true };
                },
                async return() {
                  returned = true;
                  throw new Error("post-finish close error");
                },
              };
            },
          };
        },
      };
      const router = createRouter({
        providers: [providerFor("primary", primary)],
        timeoutMs: 30,
        hooks: { onEvent: (event) => events.push(event) },
      });

      const received: StreamEvent[] = [];
      for await (const event of router.stream(REQUEST)) {
        received.push(event);
        if (event.type === "finish") {
          expect(vi.getTimerCount()).toBe(0);
          await vi.advanceTimersByTimeAsync(100);
        }
      }

      expect(received.map((event) => event.type)).toEqual(["start", "text-delta", "finish"]);
      expect(returned).toBe(true);
      expect(events.some((event) => event.type === "attempt-failed")).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
