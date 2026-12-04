import { describe, expect, it, vi } from "vitest";

import { anthropic, createRouter, custom, KerfError, memoryCooldownStore, openai } from "../../src/index.js";
import { createDeadline } from "../../src/router/deadline.js";
import { completeStructured } from "../../src/structured/structured.js";
import type { StructuredCapabilityMemo } from "../../src/structured/structured.js";
import { classifyHttpFailure } from "../../src/transports/http-errors.js";
import type { CooldownStore, RouterEvent, StructuredSchema, Transport } from "../../src/types.js";
import { fakeTransport } from "../helpers/fake-transport.js";
import { createRecordingFetch } from "../helpers/fetch.js";

const REQUEST = { messages: [{ role: "user" as const, content: "Return a city." }] };

const answerJsonSchema = {
  type: "object",
  properties: { answer: { type: "number" } },
  required: ["answer"],
};

interface Answer {
  answer: number;
}

function answerSchema(
  validate?: (value: unknown) => Answer | Promise<Answer>,
): StructuredSchema<Answer> {
  return {
    name: "answer",
    jsonSchema: answerJsonSchema,
    validate: validate ?? ((value) => value as Answer),
  };
}

function providerFor(id: string, transport: Transport): ReturnType<typeof custom> {
  return custom({ id, defaultModel: `${id}-default`, transport });
}

async function capture(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }

  throw new Error("expected completeObject to reject");
}

describe("router.completeObject", () => {
  it("uses json_schema first and succeeds with a single attempt", async () => {
    const transport = fakeTransport({ completions: [{ text: '{"answer":42}' }] });
    const router = createRouter({ providers: [providerFor("primary", transport)] });

    const result = await router.completeObject({ ...REQUEST, schema: answerSchema() });

    expect(result.mode).toBe("json_schema");
    expect(result.value).toEqual({ answer: 42 });
    expect(result.completion.route).toEqual({
      provider: "primary",
      model: "primary-default",
    });
    expect(transport.completionRequests).toHaveLength(1);
    expect(transport.completionRequests[0]?.request.responseFormat).toMatchObject({
      type: "json_schema",
      name: "answer",
    });
  });

  it("descends on unsupported_capability and memoizes the rejected mode per route", async () => {
    const transport = fakeTransport({
      completions: [
        { error: new KerfError("unsupported_capability") },
        { text: '{"answer":1}' },
        { text: '{"answer":2}' },
      ],
    });
    const router = createRouter({ providers: [providerFor("primary", transport)] });

    const first = await router.completeObject({ ...REQUEST, schema: answerSchema() });
    expect(first.mode).toBe("json_object");
    expect(first.value).toEqual({ answer: 1 });
    expect(transport.completionRequests).toHaveLength(2);
    expect(transport.completionRequests[1]?.request.responseFormat).toMatchObject({
      type: "json_object",
    });

    const second = await router.completeObject({ ...REQUEST, schema: answerSchema() });
    expect(second.mode).toBe("json_object");
    expect(second.value).toEqual({ answer: 2 });
    expect(transport.completionRequests).toHaveLength(3);
    expect(transport.completionRequests[2]?.request.responseFormat).toMatchObject({
      type: "json_object",
    });
  });

  it("descends from json_object to prompt on explicit unsupported_capability", async () => {
    const transport = fakeTransport({
      completions: [
        { error: new KerfError("unsupported_capability") },
        { error: new KerfError("unsupported_capability") },
        { text: '{"answer":3}' },
      ],
    });
    const router = createRouter({ providers: [providerFor("primary", transport)] });

    const result = await router.completeObject({ ...REQUEST, schema: answerSchema() });

    expect(result.mode).toBe("prompt");
    expect(result.value).toEqual({ answer: 3 });
    expect(transport.completionRequests).toHaveLength(3);
  });

  it("does not downgrade or fall back on a generic invalid_request", async () => {
    const primary = fakeTransport({
      completions: [{ error: new KerfError("invalid_request", { status: 400 }) }],
    });
    const secondary = fakeTransport({ completions: [{ text: '{"answer":9}' }] });
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
    });

    const error = await capture(router.completeObject({ ...REQUEST, schema: answerSchema() }));

    expect(error).toBeInstanceOf(KerfError);
    expect((error as KerfError).code).toBe("invalid_request");
    expect(primary.completionRequests).toHaveLength(1);
    expect(secondary.completionRequests).toHaveLength(0);
  });

  it("appends prompt guidance without mutating caller messages", async () => {
    const transport = fakeTransport({ completions: [{ text: '{"answer":5}' }] });
    const router = createRouter({ providers: [providerFor("primary", transport)] });
    const messages = [{ role: "user" as const, content: "Return a city." }];

    const result = await router.completeObject({
      messages,
      schema: answerSchema(),
      modes: ["prompt"],
    });

    expect(result.mode).toBe("prompt");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toBe("Return a city.");

    const sent = transport.completionRequests[0]?.request.messages;
    expect(sent).not.toBe(messages);
    expect(JSON.stringify(sent).toLowerCase()).toContain("json");
  });

  it("accepts raw JSON through the caller validator", async () => {
    const transport = fakeTransport({ completions: [{ text: '{"answer":7}' }] });
    const router = createRouter({ providers: [providerFor("primary", transport)] });

    const result = await router.completeObject({ ...REQUEST, schema: answerSchema() });

    expect(result.value).toEqual({ answer: 7 });
  });

  it("accepts fenced JSON through the caller validator", async () => {
    const transport = fakeTransport({
      completions: [{ text: '```json\n{"answer":8}\n```' }],
    });
    const router = createRouter({ providers: [providerFor("primary", transport)] });

    const result = await router.completeObject({ ...REQUEST, schema: answerSchema() });

    expect(result.value).toEqual({ answer: 8 });
  });

  it("preserves the generic result type through an async validator", async () => {
    const transport = fakeTransport({ completions: [{ text: '{"answer":11}' }] });
    const router = createRouter({ providers: [providerFor("primary", transport)] });
    const schema = answerSchema(async (value) => value as Answer);

    const result = await router.completeObject({ ...REQUEST, schema });

    expect(result.value.answer).toBe(11);
  });

  it("throws invalid_output without a paid retry when parsing fails", async () => {
    const primary = fakeTransport({ completions: [{ text: "this is not json" }] });
    const secondary = fakeTransport({ completions: [{ text: '{"answer":1}' }] });
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
    });

    const error = await capture(router.completeObject({ ...REQUEST, schema: answerSchema() }));

    expect(error).toBeInstanceOf(KerfError);
    expect((error as KerfError).code).toBe("invalid_output");
    expect(primary.completionRequests).toHaveLength(1);
    expect(secondary.completionRequests).toHaveLength(0);
  });

  it("throws invalid_output without a paid retry when validation fails", async () => {
    const primary = fakeTransport({ completions: [{ text: '{"answer":1}' }] });
    const secondary = fakeTransport({ completions: [{ text: '{"answer":1}' }] });
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
    });
    const schema = answerSchema(() => {
      throw new Error("validation rejected the payload");
    });

    const error = await capture(router.completeObject({ ...REQUEST, schema }));

    expect(error).toBeInstanceOf(KerfError);
    expect((error as KerfError).code).toBe("invalid_output");
    expect(primary.completionRequests).toHaveLength(1);
    expect(secondary.completionRequests).toHaveLength(0);
  });

  it("honors an explicit custom mode order", async () => {
    const transport = fakeTransport({ completions: [{ text: '{"answer":4}' }] });
    const router = createRouter({ providers: [providerFor("primary", transport)] });

    const result = await router.completeObject({
      ...REQUEST,
      schema: answerSchema(),
      modes: ["json_object", "json_schema"],
    });

    expect(result.mode).toBe("json_object");
    expect(transport.completionRequests[0]?.request.responseFormat).toMatchObject({
      type: "json_object",
    });
  });

  it("rejects an empty mode list without generation", async () => {
    const transport = fakeTransport({ completions: [{ text: '{"answer":1}' }] });
    const router = createRouter({ providers: [providerFor("primary", transport)] });

    const error = await capture(
      router.completeObject({ ...REQUEST, schema: answerSchema(), modes: [] }),
    );

    expect(error).toBeInstanceOf(KerfError);
    expect(["configuration", "invalid_request"]).toContain((error as KerfError).code);
    expect(transport.completionRequests).toHaveLength(0);
  });

  it("counts capability downgrades toward the shared attempt budget", async () => {
    const primary = fakeTransport({
      completions: [
        { error: new KerfError("unsupported_capability") },
        { error: new KerfError("unsupported_capability") },
        { text: '{"answer":1}' },
      ],
    });
    const secondary = fakeTransport({ completions: [{ text: '{"answer":2}' }] });
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
      policy: { maxAttempts: 2 },
    });
    await expect(router.completeObject({ ...REQUEST, schema: answerSchema() })).rejects.toMatchObject({
      code: "routes_exhausted",
    });
    expect(primary.requests).toHaveLength(2);
    expect(secondary.requests).toHaveLength(0);
  });

  it("shares the request deadline across capability downgrades", async () => {
    vi.useFakeTimers();
    try {
      const transport = fakeTransport({
        completions: [{ error: new KerfError("unsupported_capability") }, { type: "wait-for-abort" }],
      });
      const router = createRouter({ providers: [providerFor("primary", transport)], timeoutMs: 30 });
      const pending = router.completeObject({ ...REQUEST, schema: answerSchema() });
      const rejection = expect(pending).rejects.toMatchObject({ code: "timeout" });
      await vi.advanceTimersByTimeAsync(30);
      await rejection;
      expect(transport.requests).toHaveLength(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not fall back on invalid_request even when ordinary routing policy allows it", async () => {
    const primary = fakeTransport({ completions: [{ error: new KerfError("invalid_request") }] });
    const secondary = fakeTransport({ completions: [{ text: '{"answer":1}' }] });
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
      policy: { fallbackOn: ["invalid_request"] },
    });
    await expect(router.completeObject({ ...REQUEST, schema: answerSchema() })).rejects.toMatchObject({
      code: "invalid_request",
    });
    expect(secondary.requests).toHaveLength(0);
  });

  it("falls back to the next provider on a transient rate_limited failure", async () => {
    const primary = fakeTransport({
      completions: [{ error: new KerfError("rate_limited") }],
    });
    const secondary = fakeTransport({ completions: [{ text: '{"answer":6}' }] });
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
    });

    const result = await router.completeObject({ ...REQUEST, schema: answerSchema() });

    expect(result.value).toEqual({ answer: 6 });
    expect(result.completion.route.provider).toBe("secondary");
    expect(primary.completionRequests).toHaveLength(1);
    expect(secondary.completionRequests).toHaveLength(1);
  });

  it("times out when an async validator exceeds the request-wide deadline", async () => {
    vi.useFakeTimers();
    try {
      const primary = fakeTransport({ completions: [{ text: '{"answer":12}' }] });
      const secondary = fakeTransport({ completions: [{ text: '{"answer":99}' }] });
      const router = createRouter({
        providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
        timeoutMs: 30,
      });
      let validatorStarted = false;
      const schema = answerSchema(() => {
        validatorStarted = true;
        return new Promise<Answer>(() => {});
      });

      const pending = router.completeObject({ ...REQUEST, schema });
      const rejection = expect(pending).rejects.toMatchObject({
        code: "timeout",
        route: { provider: "primary", model: "primary-default" },
      });

      await vi.advanceTimersByTimeAsync(30);
      await rejection;

      expect(validatorStarted).toBe(true);
      expect(primary.completionRequests).toHaveLength(1);
      expect(secondary.completionRequests).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts when the caller signal fires during async validation", async () => {
    vi.useFakeTimers();
    try {
      const caller = new AbortController();
      const primary = fakeTransport({ completions: [{ text: '{"answer":13}' }] });
      const secondary = fakeTransport({ completions: [{ text: '{"answer":99}' }] });
      const router = createRouter({
        providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
        timeoutMs: 5_000,
      });
      let startedResolve!: () => void;
      const validatorStarted = new Promise<void>((resolve) => {
        startedResolve = resolve;
      });
      const schema = answerSchema(() => {
        startedResolve();
        return new Promise<Answer>(() => {});
      });

      const pending = router.completeObject({ ...REQUEST, schema, signal: caller.signal });
      const rejection = expect(pending).rejects.toMatchObject({
        code: "aborted",
        route: { provider: "primary", model: "primary-default" },
      });

      await validatorStarted;
      caller.abort();
      await rejection;

      expect(primary.completionRequests).toHaveLength(1);
      expect(secondary.completionRequests).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rechecks external cooldowns before capability downgrade attempts and fails over", async () => {
    const cooldowns = memoryCooldownStore();
    const primaryCalls: string[] = [];
    const primary: Transport = {
      async complete(request) {
        primaryCalls.push(request.request.responseFormat?.type ?? "prompt");
        await cooldowns.set({
          key: "primary",
          provider: "primary",
          until: Date.now() + 60_000,
          reason: "rate_limited",
        });
        throw new KerfError("unsupported_capability");
      },
      stream() {
        throw new Error("unexpected stream");
      },
    };
    const secondary = fakeTransport({ completions: [{ text: '{"answer":21}' }] });
    const events: RouterEvent[] = [];
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
      cooldowns,
      hooks: {
        onEvent(event) {
          events.push(event);
        },
      },
    });

    const result = await router.completeObject({ ...REQUEST, schema: answerSchema() });

    expect(result.value).toEqual({ answer: 21 });
    expect(result.completion.route.provider).toBe("secondary");
    expect(primaryCalls).toEqual(["json_schema"]);
    expect(secondary.completionRequests).toHaveLength(1);
    expect(events.some((e) => e.type === "route-skipped" && e.reason === "cooldown")).toBe(true);
    expect(
      events.some((e) => e.type === "fallback" && e.event.from.provider === "primary" && e.event.to.provider === "secondary" && e.event.reason === "cooldown"),
    ).toBe(true);
  });

  it("rechecks process-local cooldowns set by a concurrent request before downgrade attempts", async () => {
    const failingExternal: CooldownStore = {
      async get() {
        throw new Error("external get failed");
      },
      async set() {
        throw new Error("external set failed");
      },
      async list() {
        throw new Error("external list failed");
      },
    };
    let primaryCallCount = 0;
    let releaseFirstAttempt!: () => void;
    const firstAttemptEntered = new Promise<void>((resolve) => {
      releaseFirstAttempt = resolve;
    });
    let allowFirstAttemptThrow!: () => void;
    const firstAttemptContinue = new Promise<void>((resolve) => {
      allowFirstAttemptThrow = resolve;
    });
    const primary: Transport = {
      async complete(request) {
        primaryCallCount += 1;
        if (request.request.responseFormat?.type === "json_schema") {
          releaseFirstAttempt();
          await firstAttemptContinue;
          throw new KerfError("unsupported_capability");
        }
        if (request.request.responseFormat === undefined) {
          throw new KerfError("rate_limited");
        }
        throw new Error(`unexpected primary structured downgrade attempt: ${request.request.responseFormat.type}`);
      },
      stream() {
        throw new Error("unexpected stream");
      },
    };
    const secondary = fakeTransport({
      completions: [{ text: "concurrent-fallback" }, { text: '{"answer":22}' }],
    });
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
      cooldowns: failingExternal,
    });

    const structuredPromise = router.completeObject({ ...REQUEST, schema: answerSchema() });
    await firstAttemptEntered;

    // Concurrent request hits primary, fails with rate_limited, and records a process-local cooldown.
    const concurrentResult = await router.complete(REQUEST);
    expect(concurrentResult.text).toBe("concurrent-fallback");

    allowFirstAttemptThrow();
    const structuredResult = await structuredPromise;

    expect(structuredResult.value).toEqual({ answer: 22 });
    expect(structuredResult.completion.route.provider).toBe("secondary");
    expect(primaryCallCount).toBe(2);
    expect(secondary.completionRequests).toHaveLength(2);
  });

  it("times out when a synchronous validator spins past timeoutMs before returning", async () => {
    const primary = fakeTransport({ completions: [{ text: '{"answer":42}' }] });
    const secondary = fakeTransport({ completions: [{ text: '{"answer":99}' }] });
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
      timeoutMs: 15,
    });
    const schema = answerSchema((value) => {
      const end = performance.now() + 30;
      while (performance.now() < end) {
        // Spin synchronously to block the event loop past timeoutMs.
      }
      return value as Answer;
    });

    const error = await capture(router.completeObject({ ...REQUEST, schema }));

    expect(error).toBeInstanceOf(KerfError);
    expect(error).toMatchObject({
      code: "timeout",
      route: { provider: "primary", model: "primary-default" },
    });
    expect(primary.completionRequests).toHaveLength(1);
    expect(secondary.completionRequests).toHaveLength(0);
  });

  it("aborts when the caller signal is aborted during synchronous validation", async () => {
    const caller = new AbortController();
    const primary = fakeTransport({ completions: [{ text: '{"answer":42}' }] });
    const secondary = fakeTransport({ completions: [{ text: '{"answer":99}' }] });
    const router = createRouter({
      providers: [providerFor("primary", primary), providerFor("secondary", secondary)],
      timeoutMs: 5_000,
    });
    const schema = answerSchema((value) => {
      caller.abort();
      return value as Answer;
    });

    const error = await capture(router.completeObject({ ...REQUEST, schema, signal: caller.signal }));

    expect(error).toBeInstanceOf(KerfError);
    expect(error).toMatchObject({
      code: "aborted",
      route: { provider: "primary", model: "primary-default" },
    });
    expect(primary.completionRequests).toHaveLength(1);
    expect(secondary.completionRequests).toHaveLength(0);
  });

  it("allocates a capability memo entry only when unsupported_capability is recorded", async () => {
    const memo: StructuredCapabilityMemo = new Map();
    const route = { provider: "primary", model: "primary-default" };
    const deadline = createDeadline(5_000);
    try {
      const ok = await completeStructured(
        { ...REQUEST, schema: answerSchema() },
        (operation) =>
          operation(
            route,
            async () => ({ route, text: '{"answer":1}', toolCalls: [], finishReason: "stop" }),
            deadline,
          ),
        memo,
      );

      expect(ok.mode).toBe("json_schema");
      expect(memo.size).toBe(0);

      let calls = 0;
      const downgraded = await completeStructured(
        { ...REQUEST, schema: answerSchema() },
        (operation) =>
          operation(
            route,
            async () => {
              calls += 1;
              if (calls === 1) throw new KerfError("unsupported_capability");
              return { route, text: '{"answer":2}', toolCalls: [], finishReason: "stop" };
            },
            deadline,
          ),
        memo,
      );

      expect(downgraded.mode).toBe("json_object");
      expect(memo.size).toBe(1);
      expect(memo.get(JSON.stringify([route.provider, route.model]))?.has("json_schema")).toBe(true);
    } finally {
      deadline.dispose();
    }
  });

  it("does not poison the capability memo when OpenAI Chat rejects a URL file part", async () => {
    const recording = createRecordingFetch([
      {
        json: {
          id: "chatcmpl-ok",
          object: "chat.completion",
          created: 1,
          model: "gpt-4.1",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: '{"answer":42}' },
              finish_reason: "stop",
            },
          ],
        },
      },
    ]);
    const router = createRouter({
      providers: [
        openai({
          apiKey: "test-key",
          defaultModel: "gpt-4.1",
          fetch: recording.fetch,
        }),
      ],
    });

    const firstError = await capture(
      router.completeObject({
        messages: [
          {
            role: "user",
            content: [
              {
                type: "file",
                source: { type: "url", url: "https://files.invalid/doc.pdf" },
                mediaType: "application/pdf",
              },
            ],
          },
        ],
        schema: answerSchema(),
      }),
    );

    expect(firstError).toBeInstanceOf(KerfError);
    expect((firstError as KerfError).code).toBe("unsupported_capability");
    expect(Object.keys((firstError as KerfError).toJSON())).toEqual([
      "name",
      "message",
      "code",
      "route",
    ]);
    expect(recording.requests).toHaveLength(0);

    const second = await router.completeObject({
      ...REQUEST,
      schema: answerSchema(),
    });

    expect(second.mode).toBe("json_schema");
    expect(second.value).toEqual({ answer: 42 });
    expect(recording.requests).toHaveLength(1);
    recording.assertExhausted();
  });

  it("does not poison prompt mode when Anthropic rejects an unsupported file media type", async () => {
    const recording = createRecordingFetch([
      {
        json: {
          id: "msg-ok",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-5-5",
          content: [{ type: "text", text: '{"answer":77}' }],
          stop_reason: "end_turn",
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      },
    ]);
    const router = createRouter({
      providers: [
        anthropic({
          apiKey: "test-key",
          defaultModel: "claude-sonnet-5-5",
          fetch: recording.fetch,
        }),
      ],
    });

    const firstError = await capture(
      router.completeObject({
        messages: [
          {
            role: "user",
            content: [
              {
                type: "file",
                source: { type: "base64", data: "UEsDBA==" },
                mediaType: "application/zip",
                filename: "archive.zip",
              },
            ],
          },
        ],
        schema: answerSchema(),
      }),
    );

    expect(firstError).toBeInstanceOf(KerfError);
    expect((firstError as KerfError).code).toBe("unsupported_capability");
    expect(recording.requests).toHaveLength(0);

    const second = await router.completeObject({
      ...REQUEST,
      schema: answerSchema(),
    });

    expect(second.mode).toBe("prompt");
    expect(second.value).toEqual({ answer: 77 });
    expect(recording.requests).toHaveLength(1);
    recording.assertExhausted();
  });

  it("never memoizes prompt mode as unsupported when prompt throws unsupported_capability", async () => {
    const memo: StructuredCapabilityMemo = new Map();
    const route = { provider: "primary", model: "primary-default" };
    const deadline = createDeadline(5_000);
    try {
      const error = await capture(
        completeStructured(
          { ...REQUEST, schema: answerSchema(), modes: ["prompt"] },
          (operation) =>
            operation(
              route,
              async () => {
                throw new KerfError("unsupported_capability", { route });
              },
              deadline,
            ),
          memo,
        ),
      );

      expect(error).toBeInstanceOf(KerfError);
      expect((error as KerfError).code).toBe("unsupported_capability");
      expect(memo.size).toBe(0);

      const second = await completeStructured(
        { ...REQUEST, schema: answerSchema(), modes: ["prompt"] },
        (operation) =>
          operation(
            route,
            async () => ({ route, text: '{"answer":99}', toolCalls: [], finishReason: "stop" }),
            deadline,
          ),
        memo,
      );

      expect(second.mode).toBe("prompt");
      expect(second.value).toEqual({ answer: 99 });
      expect(memo.size).toBe(0);
    } finally {
      deadline.dispose();
    }
  });

  it("does not downgrade or memoize on non-response-format HTTP capability errors like prompt_cache_key", async () => {
    const transport = fakeTransport({
      completions: [
        {
          error: classifyHttpFailure({
            route: { provider: "primary", model: "primary-default" },
            status: 400,
            parameter: "prompt_cache_key",
            providerCode: "unsupported_parameter",
          }),
        },
        { text: '{"answer":55}' },
      ],
    });
    const router = createRouter({ providers: [providerFor("primary", transport)] });

    const error = await capture(router.completeObject({ ...REQUEST, schema: answerSchema() }));
    expect(error).toBeInstanceOf(KerfError);
    expect((error as KerfError).code).toBe("unsupported_capability");
    expect(transport.completionRequests).toHaveLength(1);

    const second = await router.completeObject({ ...REQUEST, schema: answerSchema() });
    expect(second.mode).toBe("json_schema");
    expect(second.value).toEqual({ answer: 55 });
    expect(transport.completionRequests).toHaveLength(2);
    expect(transport.completionRequests[1]?.request.responseFormat).toMatchObject({
      type: "json_schema",
    });
  });
});
