import { describe, expect, it, vi } from "vitest";

import { createRouter, custom, KerfError } from "../../src/index.js";
import type { StructuredSchema, Transport } from "../../src/types.js";
import { fakeTransport } from "../helpers/fake-transport.js";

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
});
