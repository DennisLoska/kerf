import { describe, expect, it } from "vitest";

import { KerfError } from "../../src/errors.js";
import { OpenAIChatTransport } from "../../src/transports/openai-chat.js";
import type {
  CompletionRequest,
  ContentPart,
  ModelDefinition,
  Route,
  StreamEvent,
  ToolChoice,
  TransportRequest,
} from "../../src/types.js";
import { createRecordingFetch, sseData } from "../helpers/fetch.js";
import type { RecordedRequest, RecordingFetch, SyntheticResponse } from "../helpers/fetch.js";

const API_KEY = "synthetic-key";
const BASE_URL = "https://provider.invalid/v1";

const route: Route = { provider: "openai", model: "gpt-4.1" };

const THINK_OPEN = "<think>";
const THINK_CLOSE = "</think>";
const INLINE_REASONING = `before${THINK_OPEN}hidden${THINK_CLOSE}after`;

function setup(responses: readonly SyntheticResponse[]): {
  transport: OpenAIChatTransport;
  recording: RecordingFetch;
} {
  const recording = createRecordingFetch(responses);
  const transport = new OpenAIChatTransport({
    apiKey: API_KEY,
    baseURL: BASE_URL,
    fetch: recording.fetch,
  });
  return { transport, recording };
}

function requestFor(
  request: CompletionRequest,
  options: {
    route?: Route;
    signal?: AbortSignal;
    headers?: Readonly<Record<string, string>>;
  } = {},
): TransportRequest {
  return {
    route: options.route ?? route,
    request,
    signal: options.signal ?? new AbortController().signal,
    headers: options.headers ?? {},
  };
}

function requestAt(requests: readonly RecordedRequest[], index: number): RecordedRequest {
  const request = requests[index];
  if (request === undefined) {
    throw new Error(`missing recorded request at index ${index}`);
  }
  return request;
}

function bodyOf(request: RecordedRequest): Record<string, unknown> {
  if (typeof request.body !== "object" || request.body === null) {
    throw new Error(`request body was not a JSON object: ${request.rawBody ?? "<empty>"}`);
  }
  return request.body as Record<string, unknown>;
}

function pathOf(request: RecordedRequest): string {
  return new URL(request.url).pathname;
}

function messagesOf(body: Record<string, unknown>): readonly Record<string, unknown>[] {
  const messages = body.messages;
  if (!Array.isArray(messages)) {
    throw new Error("request body has no messages array");
  }
  return messages as readonly Record<string, unknown>[];
}

function completionResponse(): SyntheticResponse {
  return {
    json: {
      id: "chatcmpl-test",
      object: "chat.completion",
      created: 1,
      model: "gpt-4.1",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "Hello" },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    },
  };
}

function streamChunk(
  delta: Record<string, unknown>,
  finishReason: string | null = null,
): Record<string, unknown> {
  return {
    id: "chatcmpl-stream",
    object: "chat.completion.chunk",
    created: 1,
    model: "gpt-4.1",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function usageChunk(): Record<string, unknown> {
  return {
    id: "chatcmpl-stream",
    object: "chat.completion.chunk",
    created: 1,
    model: "gpt-4.1",
    choices: [],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
}

function sseResponse(...payloads: readonly unknown[]): SyntheticResponse {
  return { sse: [...payloads.map((payload) => sseData(payload)), sseData("[DONE]")] };
}

async function collect(events: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const collected: StreamEvent[] = [];
  for await (const event of events) {
    collected.push(event);
  }
  return collected;
}

function textOf(events: readonly StreamEvent[]): string {
  return events
    .flatMap((event) => (event.type === "text-delta" ? [event.text] : []))
    .join("");
}

function reasoningOf(events: readonly StreamEvent[]): string {
  return events
    .flatMap((event) => (event.type === "reasoning-delta" ? [event.text] : []))
    .join("");
}

function toolCallsOf(events: readonly StreamEvent[]): readonly unknown[] {
  return events.flatMap((event) => (event.type === "tool-call" ? [event.toolCall] : []));
}

describe("OpenAIChatTransport.complete", () => {
  it("sends exactly one POST and normalizes a basic completion", async () => {
    const { transport, recording } = setup([completionResponse()]);

    const result = await transport.complete(
      requestFor({
        messages: [{ role: "user", content: "Hello" }],
        maxTokens: 64,
        temperature: 0.2,
      }),
    );

    expect(recording.requests).toHaveLength(1);
    const request = requestAt(recording.requests, 0);
    expect(request.method).toBe("POST");
    expect(pathOf(request)).toBe("/v1/chat/completions");
    expect(bodyOf(request).model).toBe("gpt-4.1");

    expect(result.route).toEqual(route);
    expect(result.text).toBe("Hello");
    expect(result.toolCalls).toEqual([]);
    expect(result.finishReason).toBe("stop");
    expect(result.usage).toEqual({ inputTokens: 3, outputTokens: 2, totalTokens: 5 });
    recording.assertExhausted();
  });

  it("uses the transport API key and ignores incoming credential headers", async () => {
    const { transport, recording } = setup([completionResponse()]);

    await transport.complete(
      requestFor(
        { messages: [{ role: "user", content: "hi" }] },
        {
          headers: {
            authorization: "Bearer attacker",
            "x-api-key": "attacker",
          },
        },
      ),
    );

    const headers = requestAt(recording.requests, 0).headers;
    expect(headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(headers["x-api-key"]).toBeUndefined();
  });

  it.each([
    { model: "gpt-6-luna", tokenField: "max_completion_tokens", sendsTemperature: false },
    { model: "gpt-4.1", tokenField: "max_tokens", sendsTemperature: true },
  ] as const)(
    "maps token and temperature options for $model",
    async ({ model, tokenField, sendsTemperature }) => {
      const { transport, recording } = setup([completionResponse()]);

      await transport.complete(
        requestFor(
          {
            messages: [{ role: "user", content: "hi" }],
            maxTokens: 128,
            temperature: 0.5,
          },
          { route: { provider: "openai", model } },
        ),
      );

      const body = bodyOf(requestAt(recording.requests, 0));
      expect(body[tokenField]).toBe(128);

      const otherTokenField =
        tokenField === "max_tokens" ? "max_completion_tokens" : "max_tokens";
      expect(body[otherTokenField]).toBeUndefined();

      if (sendsTemperature) {
        expect(body.temperature).toBe(0.5);
      } else {
        expect(body.temperature).toBeUndefined();
      }
    },
  );

  it("forwards prompt_cache_key for capable models", async () => {
    const { transport, recording } = setup([completionResponse()]);

    await transport.complete(
      requestFor({
        messages: [{ role: "user", content: "hi" }],
        promptCacheKey: "cache-abc",
      }),
    );

    expect(bodyOf(requestAt(recording.requests, 0)).prompt_cache_key).toBe("cache-abc");
  });

  it("retries once without prompt_cache_key when the provider rejects that parameter", async () => {
    const { transport, recording } = setup([
      {
        status: 400,
        json: {
          error: {
            message: "Unsupported parameter: prompt_cache_key",
            type: "invalid_request_error",
            param: "prompt_cache_key",
            code: "unsupported_parameter",
          },
        },
      },
      completionResponse(),
    ]);

    const result = await transport.complete(
      requestFor({
        messages: [{ role: "user", content: "hi" }],
        promptCacheKey: "cache-abc",
      }),
    );

    expect(recording.requests).toHaveLength(2);
    expect(bodyOf(requestAt(recording.requests, 0)).prompt_cache_key).toBe("cache-abc");
    expect(bodyOf(requestAt(recording.requests, 1)).prompt_cache_key).toBeUndefined();
    expect(result.text).toBe("Hello");
    recording.assertExhausted();
  });

  it("does not retry a generic HTTP 400", async () => {
    const { transport, recording } = setup([
      {
        status: 400,
        json: {
          error: {
            message: "Bad request",
            type: "invalid_request_error",
            param: "messages",
            code: "invalid_value",
          },
        },
      },
    ]);

    const error = await transport
      .complete(requestFor({ messages: [{ role: "user", content: "hi" }] }))
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(KerfError);
    expect((error as KerfError).code).toBe("invalid_request");
    expect(recording.requests).toHaveLength(1);
  });

  it("translates tools and every tool choice variant", async () => {
    const weatherTool = {
      name: "get_weather",
      description: "Get the weather",
      inputSchema: {
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
      },
      strict: true,
    } as const;

    const cases: readonly { choice: ToolChoice; expected: unknown }[] = [
      { choice: "auto", expected: "auto" },
      { choice: "none", expected: "none" },
      { choice: "required", expected: "required" },
      {
        choice: { name: "get_weather" },
        expected: { type: "function", function: { name: "get_weather" } },
      },
    ];

    for (const { choice, expected } of cases) {
      const { transport, recording } = setup([completionResponse()]);

      await transport.complete(
        requestFor({
          messages: [{ role: "user", content: "hi" }],
          tools: [weatherTool],
          toolChoice: choice,
        }),
      );

      const body = bodyOf(requestAt(recording.requests, 0));
      expect(body.tools, JSON.stringify(choice)).toEqual([
        {
          type: "function",
          function: {
            name: "get_weather",
            description: "Get the weather",
            parameters: weatherTool.inputSchema,
            strict: true,
          },
        },
      ]);
      expect(body.tool_choice, JSON.stringify(choice)).toEqual(expected);
    }
  });

  it("serializes assistant tool calls and tool results across turns", async () => {
    const { transport, recording } = setup([completionResponse()]);

    await transport.complete(
      requestFor({
        messages: [
          { role: "user", content: "What is the weather in Paris?" },
          {
            role: "assistant",
            toolCalls: [
              { id: "call_1", name: "get_weather", arguments: '{"city":"Paris"}' },
            ],
          },
          { role: "tool", toolCallId: "call_1", content: "sunny" },
        ],
      }),
    );

    const messages = messagesOf(bodyOf(requestAt(recording.requests, 0)));

    expect(messages[1]).toMatchObject({
      role: "assistant",
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "get_weather", arguments: '{"city":"Paris"}' },
        },
      ],
    });
    expect(messages[1]?.content ?? null).toBeNull();
    expect(messages[2]).toEqual({ role: "tool", tool_call_id: "call_1", content: "sunny" });
  });

  it("maps URL and base64 images to image_url content", async () => {
    const content: readonly ContentPart[] = [
      { type: "text", text: "look" },
      { type: "image", source: { type: "url", url: "https://img.invalid/a.png" } },
      { type: "image", source: { type: "base64", data: "AAA" }, mediaType: "image/png" },
    ];
    const { transport, recording } = setup([completionResponse()]);

    await transport.complete(
      requestFor({ messages: [{ role: "user", content }] }),
    );

    const messages = messagesOf(bodyOf(requestAt(recording.requests, 0)));
    expect(messages[0]?.content).toEqual([
      { type: "text", text: "look" },
      { type: "image_url", image_url: { url: "https://img.invalid/a.png" } },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
    ]);
  });

  it("maps base64 files to file content parts", async () => {
    const content: readonly ContentPart[] = [
      {
        type: "file",
        source: { type: "base64", data: "JVBERi0=" },
        mediaType: "application/pdf",
        filename: "doc.pdf",
      },
    ];
    const { transport, recording } = setup([completionResponse()]);

    await transport.complete(
      requestFor({ messages: [{ role: "user", content }] }),
    );

    const messages = messagesOf(bodyOf(requestAt(recording.requests, 0)));
    const parts = messages[0]?.content as readonly Record<string, unknown>[];

    expect(parts).toEqual([
      {
        type: "file",
        file: { filename: "doc.pdf", file_data: "data:application/pdf;base64,JVBERi0=" },
      },
    ]);
  });

  it("rejects URL files with unsupported_capability before making any HTTP request", async () => {
    const content: readonly ContentPart[] = [
      {
        type: "file",
        source: { type: "url", url: "https://files.invalid/doc.pdf" },
        mediaType: "application/pdf",
        filename: "remote.pdf",
      },
    ];

    const completeSetup = setup([]);
    const completeError = await completeSetup.transport
      .complete(requestFor({ messages: [{ role: "user", content }] }))
      .catch((caught: unknown) => caught);

    expect(completeError).toBeInstanceOf(KerfError);
    expect((completeError as KerfError).code).toBe("unsupported_capability");
    expect((completeError as KerfError).route).toEqual(route);
    expect(completeSetup.recording.requests).toHaveLength(0);

    const streamSetup = setup([]);
    const streamError = await collect(
      streamSetup.transport.stream(requestFor({ messages: [{ role: "user", content }] })),
    ).catch((caught: unknown) => caught);

    expect(streamError).toBeInstanceOf(KerfError);
    expect((streamError as KerfError).code).toBe("unsupported_capability");
    expect((streamError as KerfError).route).toEqual(route);
    expect(streamSetup.recording.requests).toHaveLength(0);
  });

  it("maps a json_object response format", async () => {
    const { transport, recording } = setup([completionResponse()]);

    await transport.complete(
      requestFor({
        messages: [{ role: "user", content: "hi" }],
        responseFormat: { type: "json_object" },
      }),
    );

    expect(bodyOf(requestAt(recording.requests, 0)).response_format).toEqual({
      type: "json_object",
    });
  });

  it("maps a named json_schema response format", async () => {
    const schema = { type: "object", properties: { name: { type: "string" } } };
    const { transport, recording } = setup([completionResponse()]);

    await transport.complete(
      requestFor({
        messages: [{ role: "user", content: "hi" }],
        responseFormat: { type: "json_schema", name: "person", schema, strict: true },
      }),
    );

    expect(bodyOf(requestAt(recording.requests, 0)).response_format).toEqual({
      type: "json_schema",
      json_schema: { name: "person", schema, strict: true },
    });
  });

  it("normalizes cached and reasoning token counts", async () => {
    const { transport } = setup([
      {
        json: {
          id: "chatcmpl-usage",
          object: "chat.completion",
          created: 1,
          model: "gpt-4.1",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "Hello" },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 5,
            total_tokens: 15,
            prompt_tokens_details: { cached_tokens: 4 },
            completion_tokens_details: { reasoning_tokens: 2 },
          },
        },
      },
    ]);

    const result = await transport.complete(
      requestFor({ messages: [{ role: "user", content: "hi" }] }),
    );

    expect(result.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      cachedInputTokens: 4,
      reasoningTokens: 2,
    });
  });
});

describe("OpenAIChatTransport.stream", () => {
  it("streams text deltas and one finish with usage from a trailing chunk", async () => {
    const { transport, recording } = setup([
      sseResponse(
        streamChunk({ role: "assistant", content: "Hel" }),
        streamChunk({ content: "lo" }),
        streamChunk({}, "stop"),
        usageChunk(),
      ),
    ]);

    const events = await collect(
      transport.stream(requestFor({ messages: [{ role: "user", content: "hi" }] })),
    );

    expect(events[0]).toEqual({ type: "start", route });
    expect(textOf(events)).toBe("Hello");

    const finishes = events.filter((event) => event.type === "finish");
    expect(finishes).toHaveLength(1);
    expect(finishes[0]).toEqual({
      type: "finish",
      route,
      reason: "stop",
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    });

    const body = bodyOf(requestAt(recording.requests, 0));
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
    recording.assertExhausted();
  });

  it("strips inline and dedicated reasoning in strip mode", async () => {
    const { transport } = setup([
      sseResponse(
        streamChunk({ content: INLINE_REASONING }),
        streamChunk({ reasoning_content: "private" }),
        streamChunk({}, "stop"),
        usageChunk(),
      ),
    ]);

    const events = await collect(
      transport.stream(
        requestFor({
          messages: [{ role: "user", content: "hi" }],
          reasoning: "strip",
        }),
      ),
    );

    expect(textOf(events)).toBe("beforeafter");
    expect(reasoningOf(events)).toBe("");
    expect(textOf(events)).not.toContain("hidden");
    expect(textOf(events)).not.toContain("private");
  });

  it("preserves inline reasoning text and emits dedicated reasoning in preserve mode", async () => {
    const { transport } = setup([
      sseResponse(
        streamChunk({ content: INLINE_REASONING }),
        streamChunk({ reasoning_content: "private" }),
        streamChunk({}, "stop"),
        usageChunk(),
      ),
    ]);

    const events = await collect(
      transport.stream(
        requestFor({
          messages: [{ role: "user", content: "hi" }],
          reasoning: "preserve",
        }),
      ),
    );

    expect(textOf(events)).toBe(INLINE_REASONING);
    expect(reasoningOf(events)).toBe("private");
  });

  it("streams tool-call deltas and assembles the final tool call", async () => {
    const { transport } = setup([
      sseResponse(
        streamChunk({
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "call_1",
              type: "function",
              function: { name: "get_weather", arguments: '{"city":' },
            },
          ],
        }),
        streamChunk({
          tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }],
        }),
        streamChunk({}, "tool_calls"),
        usageChunk(),
      ),
    ]);

    const events = await collect(
      transport.stream(requestFor({ messages: [{ role: "user", content: "hi" }] })),
    );

    const deltas = events.filter(
      (event): event is Extract<StreamEvent, { type: "tool-call-delta" }> =>
        event.type === "tool-call-delta",
    );
    expect(deltas.length).toBeGreaterThanOrEqual(2);
    expect(deltas[0]).toMatchObject({ index: 0, id: "call_1", name: "get_weather" });
    expect(deltas[1]?.argumentsDelta).toBe('"Paris"}');

    expect(toolCallsOf(events)).toEqual([
      { id: "call_1", name: "get_weather", arguments: '{"city":"Paris"}' },
    ]);

    const finishes = events.filter((event) => event.type === "finish");
    expect(finishes).toHaveLength(1);
    expect(finishes[0]).toMatchObject({ type: "finish", reason: "tool_calls" });
  });

  it("forwards the caller abort signal and rejects with an aborted KerfError", async () => {
    const { transport, recording } = setup([{ pending: true }]);
    const controller = new AbortController();

    const pending = transport
      .complete(
        requestFor({ messages: [{ role: "user", content: "hi" }] }, {
          signal: controller.signal,
        }),
      )
      .catch((caught: unknown) => caught);

    await recording.waitForRequests(1);
    controller.abort();

    const error = await pending;
    expect(error).toBeInstanceOf(KerfError);
    expect((error as KerfError).code).toBe("aborted");
    expect(requestAt(recording.requests, 0).signal?.aborted).toBe(true);
  });

  it("rejects a truncated stream that closes without a finish_reason chunk", async () => {
    const { transport, recording } = setup([
      {
        sse: [
          sseData(streamChunk({ role: "assistant", content: "partial" })),
        ],
      },
    ]);

    const collected: StreamEvent[] = [];
    let caught: unknown;
    try {
      for await (const event of transport.stream(
        requestFor({ messages: [{ role: "user", content: "hi" }] }),
      )) {
        collected.push(event);
      }
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(KerfError);
    expect((caught as KerfError).code).toBe("invalid_output");
    expect((caught as KerfError).route).toEqual(route);
    expect(collected.some((event) => event.type === "finish")).toBe(false);
    expect(textOf(collected)).toBe("partial");
    expect(recording.requests).toHaveLength(1);
  });

  it("rejects an empty stream without emitting start or finish", async () => {
    const { transport, recording } = setup([{ sse: [sseData("[DONE]")] }]);

    const collected: StreamEvent[] = [];
    let caught: unknown;
    try {
      for await (const event of transport.stream(
        requestFor({ messages: [{ role: "user", content: "hi" }] }),
      )) {
        collected.push(event);
      }
    } catch (error) {
      caught = error;
    }

    expect(collected).toEqual([]);
    expect(caught).toBeInstanceOf(KerfError);
    expect((caught as KerfError).code).toBe("invalid_output");
    expect((caught as KerfError).route).toEqual(route);
    expect(recording.requests).toHaveLength(1);
  });

  it("defers start until the first non-error chunk arrives", async () => {
    const errorChunkSetup = setup([
      {
        sse: [
          `event: error\ndata: ${JSON.stringify({ error: { message: "overloaded", type: "server_error" } })}\n\n`,
        ],
      },
    ]);

    const collected: StreamEvent[] = [];
    let caught: unknown;
    try {
      for await (const event of errorChunkSetup.transport.stream(
        requestFor({ messages: [{ role: "user", content: "hi" }] }),
      )) {
        collected.push(event);
      }
    } catch (error) {
      caught = error;
    }

    expect(collected).toEqual([]);
    expect(caught).toBeInstanceOf(KerfError);
    expect((caught as KerfError).route).toEqual(route);
  });
});

describe("OpenAIChatTransport catalog and health", () => {
  it("lists models through GET /v1/models", async () => {
    const { transport, recording } = setup([
      {
        json: {
          object: "list",
          data: [
            { id: "gpt-4.1", object: "model", created: 1, owned_by: "openai" },
            { id: "gpt-6-luna", object: "model", created: 1, owned_by: "openai" },
          ],
        },
      },
    ]);

    const models = await transport.listModels({ signal: new AbortController().signal });

    expect(recording.requests).toHaveLength(1);
    const request = requestAt(recording.requests, 0);
    expect(request.method).toBe("GET");
    expect(pathOf(request)).toBe("/v1/models");
    expect(models.map((model: ModelDefinition) => model.id)).toEqual(["gpt-4.1", "gpt-6-luna"]);
  });

  it("probes readiness through GET /v1/models without generating", async () => {
    const { transport, recording } = setup([
      {
        json: {
          object: "list",
          data: [{ id: "gpt-4.1", object: "model", created: 1, owned_by: "openai" }],
        },
      },
    ]);

    const health = await transport.probe({ signal: new AbortController().signal });

    expect(health).toBe("ready");
    expect(recording.requests).toHaveLength(1);
    expect(pathOf(requestAt(recording.requests, 0))).toBe("/v1/models");
  });

  it("reports unreachable when the probe fails", async () => {
    const { transport, recording } = setup([
      {
        status: 503,
        json: { error: { message: "unavailable", type: "server_error" } },
      },
    ]);

    const health = await transport.probe({ signal: new AbortController().signal });

    expect(health).toBe("unreachable");
    expect(recording.requests).toHaveLength(1);
  });
});

describe("OpenAIChatTransport retry policy", () => {
  it("makes exactly one request for HTTP 429 and preserves retryAfterMs", async () => {
    const { transport, recording } = setup([
      {
        status: 429,
        headers: { "retry-after": "2" },
        json: { error: { message: "slow down", type: "rate_limit_error" } },
      },
    ]);

    const error = await transport
      .complete(requestFor({ messages: [{ role: "user", content: "hi" }] }))
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(KerfError);
    expect((error as KerfError).code).toBe("rate_limited");
    expect((error as KerfError).retryAfterMs).toBe(2_000);
    expect(recording.requests).toHaveLength(1);
  });

  it("makes exactly one request for HTTP 503 and preserves retryAfterMs", async () => {
    const { transport, recording } = setup([
      {
        status: 503,
        headers: { "retry-after": "5" },
        json: { error: { message: "unavailable", type: "server_error" } },
      },
    ]);

    const error = await transport
      .complete(requestFor({ messages: [{ role: "user", content: "hi" }] }))
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(KerfError);
    expect((error as KerfError).code).toBe("provider_unavailable");
    expect((error as KerfError).retryAfterMs).toBe(5_000);
    expect(recording.requests).toHaveLength(1);
  });

  it("classifies invalid_value on prompt_cache_key as invalid_request without retrying", async () => {
    const { transport, recording } = setup([
      {
        status: 400,
        json: {
          error: {
            message: "Invalid prompt_cache_key",
            type: "invalid_request_error",
            param: "prompt_cache_key",
            code: "invalid_value",
          },
        },
      },
    ]);

    const error = await transport
      .complete(
        requestFor({
          messages: [{ role: "user", content: "hi" }],
          promptCacheKey: "bad-key",
        }),
      )
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(KerfError);
    expect((error as KerfError).code).toBe("invalid_request");
    expect(recording.requests).toHaveLength(1);
  });

  it("classifies invalid_request_error on response_format without unsupported code as invalid_request", async () => {
    const { transport, recording } = setup([
      {
        status: 400,
        json: {
          error: {
            message: "Invalid schema in response_format",
            type: "invalid_request_error",
            param: "response_format",
          },
        },
      },
    ]);

    const error = await transport
      .complete(
        requestFor({
          messages: [{ role: "user", content: "hi" }],
          responseFormat: { type: "json_object" },
        }),
      )
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(KerfError);
    expect((error as KerfError).code).toBe("invalid_request");
    expect(recording.requests).toHaveLength(1);
  });

  it("classifies malformed JSON completion responses as internal rather than provider_unavailable", async () => {
    const { transport, recording } = setup([
      {
        status: 200,
        headers: { "content-type": "application/json" },
        text: "{not-json",
      },
    ]);

    const error = await transport
      .complete(requestFor({ messages: [{ role: "user", content: "hi" }] }))
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(KerfError);
    expect((error as KerfError).code).toBe("internal");
    expect((error as KerfError).code).not.toBe("provider_unavailable");
    expect((error as KerfError).route).toEqual(route);
    expect(recording.requests).toHaveLength(1);
  });

  it("classifies malformed SSE JSON and unexpected stream errors as internal rather than provider_unavailable", async () => {
    const malformedSse = setup([{ sse: ["data: {not-json\n\n"] }]);

    const sseError = await collect(
      malformedSse.transport.stream(requestFor({ messages: [{ role: "user", content: "hi" }] })),
    ).catch((caught: unknown) => caught);

    expect(sseError).toBeInstanceOf(KerfError);
    expect((sseError as KerfError).code).toBe("internal");
    expect((sseError as KerfError).code).not.toBe("provider_unavailable");
    expect((sseError as KerfError).route).toEqual(route);

    const malformedChunk = setup([
      sseResponse({
        id: "chatcmpl-stream",
        object: "chat.completion.chunk",
        created: 1,
        model: "gpt-4.1",
        choices: null,
      }),
    ]);

    const chunkError = await collect(
      malformedChunk.transport.stream(requestFor({ messages: [{ role: "user", content: "hi" }] })),
    ).catch((caught: unknown) => caught);

    expect(chunkError).toBeInstanceOf(KerfError);
    expect((chunkError as KerfError).code).toBe("internal");
    expect((chunkError as KerfError).code).not.toBe("provider_unavailable");
    expect((chunkError as KerfError).route).toEqual(route);
  });

  it("classifies confirmed network errors and mid-stream socket disconnects as provider_unavailable", async () => {
    const { transport } = setup([{ networkError: "fetch failed" }]);

    const connectionError = await transport
      .complete(requestFor({ messages: [{ role: "user", content: "hi" }] }))
      .catch((caught: unknown) => caught);

    expect(connectionError).toBeInstanceOf(KerfError);
    expect((connectionError as KerfError).code).toBe("provider_unavailable");

    const streamDisconnectTransport = new OpenAIChatTransport({
      apiKey: API_KEY,
      baseURL: BASE_URL,
      fetch: async () =>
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
        ),
    });

    const streamError = await collect(
      streamDisconnectTransport.stream(requestFor({ messages: [{ role: "user", content: "hi" }] })),
    ).catch((caught: unknown) => caught);

    expect(streamError).toBeInstanceOf(KerfError);
    expect((streamError as KerfError).code).toBe("provider_unavailable");
    expect((streamError as KerfError).route).toEqual(route);
  });

  it("classifies UND_ERR_INVALID_ARG thrown by fetch as internal rather than provider_unavailable", async () => {
    const directInvalidArgTransport = new OpenAIChatTransport({
      apiKey: API_KEY,
      baseURL: BASE_URL,
      fetch: async () => {
        throw Object.assign(new Error("invalid argument"), { code: "UND_ERR_INVALID_ARG" });
      },
    });

    const directError = await directInvalidArgTransport
      .complete(requestFor({ messages: [{ role: "user", content: "hi" }] }))
      .catch((caught: unknown) => caught);

    expect(directError).toBeInstanceOf(KerfError);
    expect((directError as KerfError).code).toBe("internal");
    expect((directError as KerfError).code).not.toBe("provider_unavailable");
    expect((directError as KerfError).route).toEqual(route);

    const wrappedInvalidArgTransport = new OpenAIChatTransport({
      apiKey: API_KEY,
      baseURL: BASE_URL,
      fetch: async () => {
        const cause = Object.assign(new Error("invalid argument"), {
          code: "UND_ERR_INVALID_ARG",
        });
        throw new TypeError("fetch failed", { cause });
      },
    });

    const wrappedError = await wrappedInvalidArgTransport
      .complete(requestFor({ messages: [{ role: "user", content: "hi" }] }))
      .catch((caught: unknown) => caught);

    expect(wrappedError).toBeInstanceOf(KerfError);
    expect((wrappedError as KerfError).code).toBe("internal");
    expect((wrappedError as KerfError).code).not.toBe("provider_unavailable");
    expect((wrappedError as KerfError).route).toEqual(route);

    const undiciSocketTransport = new OpenAIChatTransport({
      apiKey: API_KEY,
      baseURL: BASE_URL,
      fetch: async () => {
        const cause = Object.assign(new Error("other side closed"), {
          code: "UND_ERR_SOCKET",
        });
        throw new TypeError("fetch failed", { cause });
      },
    });

    const socketError = await undiciSocketTransport
      .complete(requestFor({ messages: [{ role: "user", content: "hi" }] }))
      .catch((caught: unknown) => caught);

    expect(socketError).toBeInstanceOf(KerfError);
    expect((socketError as KerfError).code).toBe("provider_unavailable");
    expect((socketError as KerfError).route).toEqual(route);
  });

  it("does not classify UND_ERR_RESPONSE_STATUS_CODE as provider_unavailable", async () => {
    const directTransport = new OpenAIChatTransport({
      apiKey: API_KEY,
      baseURL: BASE_URL,
      fetch: async () => {
        throw Object.assign(new Error("response status code error"), {
          code: "UND_ERR_RESPONSE_STATUS_CODE",
        });
      },
    });

    const directError = await directTransport
      .complete(requestFor({ messages: [{ role: "user", content: "hi" }] }))
      .catch((caught: unknown) => caught);

    expect(directError).toBeInstanceOf(KerfError);
    expect((directError as KerfError).code).toBe("internal");
    expect((directError as KerfError).code).not.toBe("provider_unavailable");
    expect((directError as KerfError).route).toEqual(route);

    const wrappedTransport = new OpenAIChatTransport({
      apiKey: API_KEY,
      baseURL: BASE_URL,
      fetch: async () => {
        const cause = Object.assign(new Error("response status code error"), {
          code: "UND_ERR_RESPONSE_STATUS_CODE",
        });
        throw new TypeError("fetch failed", { cause });
      },
    });

    const wrappedError = await wrappedTransport
      .complete(requestFor({ messages: [{ role: "user", content: "hi" }] }))
      .catch((caught: unknown) => caught);

    expect(wrappedError).toBeInstanceOf(KerfError);
    expect((wrappedError as KerfError).code).toBe("internal");
    expect((wrappedError as KerfError).code).not.toBe("provider_unavailable");
    expect((wrappedError as KerfError).route).toEqual(route);
  });

  it("classifies non-network custom fetch errors as internal and propagates KerfError causes", async () => {
    const ssrfTransport = new OpenAIChatTransport({
      apiKey: API_KEY,
      baseURL: BASE_URL,
      fetch: async () => {
        throw new Error("SSRF blocked");
      },
    });

    const ssrfError = await ssrfTransport
      .complete(requestFor({ messages: [{ role: "user", content: "hi" }] }))
      .catch((caught: unknown) => caught);

    expect(ssrfError).toBeInstanceOf(KerfError);
    expect((ssrfError as KerfError).code).toBe("internal");
    expect((ssrfError as KerfError).code).not.toBe("provider_unavailable");
    expect((ssrfError as KerfError).route).toEqual(route);

    const thrownPolicyError = new KerfError("policy");
    const policyTransport = new OpenAIChatTransport({
      apiKey: API_KEY,
      baseURL: BASE_URL,
      fetch: async () => {
        throw thrownPolicyError;
      },
    });

    const policyError = await policyTransport
      .complete(requestFor({ messages: [{ role: "user", content: "hi" }] }))
      .catch((caught: unknown) => caught);

    expect(policyError).toBe(thrownPolicyError);
    expect(policyError).toBeInstanceOf(KerfError);
    expect((policyError as KerfError).code).toBe("policy");
  });
});

describe("OpenAIChatTransport edge cases and abort paths", () => {
  it("normalizes Headers instances, tuple headers, models metadata, system/assistant/tool parts, and text responseFormat", async () => {
    const recording = createRecordingFetch([
      {
        json: {
          id: "chatcmpl-edge",
          object: "chat.completion",
          created: 1,
          model: "gpt-4.1",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "done",
                reasoning: "internal steps",
              },
              finish_reason: "length",
            },
          ],
        },
      },
      {
        json: {
          id: "chatcmpl-filter",
          object: "chat.completion",
          created: 1,
          model: "gpt-4.1",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "" },
              finish_reason: "content_filter",
            },
          ],
        },
      },
      {
        json: {
          id: "chatcmpl-unknown",
          object: "chat.completion",
          created: 1,
          model: "gpt-4.1",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "mystery" },
              finish_reason: "unexpected_reason",
            },
          ],
        },
      },
    ]);

    const transportWithHeaders = new OpenAIChatTransport({
      apiKey: API_KEY,
      baseURL: BASE_URL,
      headers: new Headers({ "x-custom-h": "from-headers", authorization: "Bearer blocked" }),
      models: [{ id: "gpt-4.1", name: "GPT 4.1", capabilities: { temperature: true } }],
      fetch: recording.fetch,
    });

    const first = await transportWithHeaders.complete(
      requestFor({
        messages: [
          { role: "system", content: [{ type: "text", text: "System part" }] },
          { role: "user", content: "Hi" },
          { role: "assistant", content: "Ack" },
          { role: "assistant", content: [{ type: "text", text: "Part ack" }] },
          { role: "tool", toolCallId: "tc-1", content: [{ type: "text", text: "tool out" }] },
        ],
        responseFormat: { type: "text" },
        reasoning: "preserve",
      }),
    );

    expect(first.finishReason).toBe("length");
    expect(first.reasoning).toBe("internal steps");
    expect(first.text).toBe("done");
    expect(requestAt(recording.requests, 0).headers["x-custom-h"]).toBe("from-headers");
    expect(requestAt(recording.requests, 0).headers.authorization).toBe(`Bearer ${API_KEY}`);

    const transportWithTuples = new OpenAIChatTransport({
      apiKey: API_KEY,
      baseURL: BASE_URL,
      headers: [
        ["x-tuple-hdr", "tuple-val"],
        ["x-api-key", "blocked"],
      ],
      fetch: recording.fetch,
    });

    const second = await transportWithTuples.complete(
      requestFor({ messages: [{ role: "system", content: "sys" }, { role: "user", content: "hi" }] }),
    );
    expect(second.finishReason).toBe("content_filter");
    expect(requestAt(recording.requests, 1).headers["x-tuple-hdr"]).toBe("tuple-val");

    const third = await transportWithTuples.complete(
      requestFor({ messages: [{ role: "user", content: "hi" }] }),
    );
    expect(third.finishReason).toBe("unknown");
    recording.assertExhausted();
  });

  it("rejects non-text parts in system messages and empty choices in completion responses", async () => {
    const { transport } = setup([
      {
        json: {
          id: "chatcmpl-empty",
          object: "chat.completion",
          created: 1,
          model: "gpt-4.1",
          choices: [],
        },
      },
    ]);

    const invalidPartErr = await transport
      .complete(
        requestFor({
          messages: [
            {
              role: "system",
              content: [{ type: "image", source: { type: "url", url: "https://example.test/a.png" } }],
            },
          ],
        }),
      )
      .catch((caught: unknown) => caught);
    expect(invalidPartErr).toBeInstanceOf(KerfError);
    expect((invalidPartErr as KerfError).code).toBe("invalid_request");

    const emptyChoicesErr = await transport
      .complete(requestFor({ messages: [{ role: "user", content: "hi" }] }))
      .catch((caught: unknown) => caught);
    expect(emptyChoicesErr).toBeInstanceOf(KerfError);
    expect((emptyChoicesErr as KerfError).code).toBe("invalid_output");
  });

  it("handles pre-aborted signals across complete, stream, and listModels, and aborts stream on early break", async () => {
    const aborted = new AbortController();
    aborted.abort();
    const { transport, recording } = setup([]);

    const completeErr = await transport
      .complete(requestFor({ messages: [{ role: "user", content: "hi" }] }, { signal: aborted.signal }))
      .catch((caught: unknown) => caught);
    expect((completeErr as KerfError).code).toBe("aborted");

    const streamErr = await collect(
      transport.stream(requestFor({ messages: [{ role: "user", content: "hi" }] }, { signal: aborted.signal })),
    ).catch((caught: unknown) => caught);
    expect((streamErr as KerfError).code).toBe("aborted");

    const listErr = await transport
      .listModels({ signal: aborted.signal })
      .catch((caught: unknown) => caught);
    expect((listErr as KerfError).code).toBe("aborted");
    expect(recording.requests).toHaveLength(0);

    // Early break during streaming triggers sdkStream.controller.abort()
    const streamSetup = setup([
      sseResponse(
        {
          id: "c1",
          object: "chat.completion.chunk",
          created: 1,
          model: "gpt-4.1",
          choices: [{ index: 0, delta: { reasoning_content: "thinking..." }, finish_reason: null }],
        },
        {
          id: "c2",
          object: "chat.completion.chunk",
          created: 1,
          model: "gpt-4.1",
          choices: [{ index: 0, delta: { content: "answer" }, finish_reason: null }],
        },
        {
          id: "c3",
          object: "chat.completion.chunk",
          created: 1,
          model: "gpt-4.1",
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, id: "t1", function: { name: "fn", arguments: "{}" } }] },
              finish_reason: "tool_calls",
            },
          ],
        },
      ),
    ]);

    const received: StreamEvent[] = [];
    for await (const event of streamSetup.transport.stream(
      requestFor({ messages: [{ role: "user", content: "hi" }] }),
    )) {
      received.push(event);
      if (event.type === "text-delta") {
        break;
      }
    }
    expect(received.some((e) => e.type === "reasoning-activity" && e.active === false)).toBe(true);
  });

  it("retries stream without prompt_cache_key on unsupported_parameter and maps listModels errors", async () => {
    const { transport, recording } = setup([
      {
        status: 400,
        json: {
          error: {
            code: "unsupported_parameter",
            param: "prompt_cache_key",
            message: "unsupported",
          },
        },
      },
      sseResponse({
        id: "c1",
        object: "chat.completion.chunk",
        created: 1,
        model: "gpt-4.1",
        choices: [{ index: 0, delta: { content: "retried ok" }, finish_reason: "stop" }],
      }),
      // listModels with empty id filtered out
      {
        json: {
          object: "list",
          data: [{ id: "" }, { id: "gpt-4.1", object: "model" }],
        },
      },
      // listModels HTTP failure
      {
        status: 500,
        json: { error: { message: "boom", type: "server_error" } },
      },
    ]);

    const events = await collect(
      transport.stream(
        requestFor({
          messages: [{ role: "user", content: "hi" }],
          promptCacheKey: "cache-k",
        }),
      ),
    );
    expect(events.some((e) => e.type === "text-delta" && e.text === "retried ok")).toBe(true);
    expect(recording.requests).toHaveLength(2);
    expect((recording.requests[0]?.body as Record<string, unknown>).prompt_cache_key).toBe("cache-k");
    expect((recording.requests[1]?.body as Record<string, unknown>).prompt_cache_key).toBeUndefined();

    const models = await transport.listModels({ signal: new AbortController().signal });
    expect(models.map((m) => m.id)).toEqual(["gpt-4.1"]);

    const listErr = await transport
      .listModels({ signal: new AbortController().signal })
      .catch((caught: unknown) => caught);
    expect((listErr as KerfError).code).toBe("provider_unavailable");
    recording.assertExhausted();
  });
});

describe("OpenCode Go MissingSessionID exact diagnostic at the Chat transport", () => {
  const goRoute: Route = { provider: "opencode-go", model: "deepseek-v4.1-flash" };
  const cacheRejection = {
    type: "invalid_request_error",
    param: "prompt_cache_key",
    code: "unsupported_parameter",
    message: "Unsupported parameter: prompt_cache_key",
  };

  function goSetup(
    responses: readonly SyntheticResponse[],
    providerKind: "opencode-go" | "openai-compatible" = "opencode-go",
  ): { transport: OpenAIChatTransport; recording: RecordingFetch } {
    const recording = createRecordingFetch(responses);
    const transport = new OpenAIChatTransport({
      apiKey: API_KEY,
      baseURL: BASE_URL,
      fetch: recording.fetch,
      providerKind,
    });
    return { transport, recording };
  }

  function goRequest(promptCacheKey?: string): TransportRequest {
    return requestFor(
      { messages: [{ role: "user", content: "hi" }], ...(promptCacheKey !== undefined ? { promptCacheKey } : {}) },
      { route: goRoute },
    );
  }

  async function completeError(transport: OpenAIChatTransport, request: TransportRequest): Promise<KerfError> {
    const error = await transport.complete(request).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(KerfError);
    return error as KerfError;
  }

  async function streamError(transport: OpenAIChatTransport, request: TransportRequest): Promise<KerfError> {
    const error = await collect(transport.stream(request)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(KerfError);
    return error as KerfError;
  }

  it("keeps the exact top-level/one-level semantics: an identifier two levels deep in an HTTP 400 stays generic", async () => {
    for (const key of ["type", "code"] as const) {
      const body = { error: { error: { [key]: "MissingSessionID" } } };
      const complete = goSetup([{ status: 400, json: body }]);
      expect(await completeError(complete.transport, goRequest())).toMatchObject({ code: "invalid_request", status: 400 });
      const stream = goSetup([{ status: 400, json: body }]);
      expect(await streamError(stream.transport, goRequest())).toMatchObject({ code: "invalid_request", status: 400 });
    }
    // Positive controls at the top level and one level deep.
    for (const body of [{ type: "MissingSessionID" }, { error: { code: "MissingSessionID" } }]) {
      const { transport } = goSetup([{ status: 400, json: body }]);
      expect(await completeError(transport, goRequest())).toMatchObject({ code: "configuration", status: 400 });
    }
  });

  it("keeps an identifier two levels deep in a Chat SSE error event generic", async () => {
    for (const frame of [
      sseData({ error: { error: { type: "MissingSessionID" } } }),
      `event: error\n${sseData({ error: { error: { code: "MissingSessionID" } } })}`,
    ]) {
      const { transport } = goSetup([{ sse: [frame] }]);
      expect((await streamError(transport, goRequest())).code).toBe("internal");
    }
    const { transport } = goSetup([{ sse: [sseData({ error: { type: "MissingSessionID" } })] }]);
    expect((await streamError(transport, goRequest())).code).toBe("configuration");
  });

  it("parses SSE payloads with escaped property names before deciding whether the SDK throws", async () => {
    // `\u0065rror` decodes to `error`, so the SDK throws on this first event.
    const escapedFirst = 'data: {"\\u0065rror":{"type":"overloaded","message":"x"}}\n\n';
    const outerEnvelope = sseData({ type: "MissingSessionID", error: { message: "x" } });
    const later = goSetup([{ sse: [escapedFirst, outerEnvelope] }]);
    expect((await streamError(later.transport, goRequest())).code).toBe("internal");

    const escapedEnvelope = 'data: {"type":"MissingSessionID","\\u0065rror":{"message":"x"}}\n\n';
    const exact = goSetup([{ sse: [escapedEnvelope] }]);
    expect((await streamError(exact.transport, goRequest())).code).toBe("configuration");
  });

  it("matches the SDK's per-line BOM normalization before considering later SSE errors", async () => {
    const laterEnvelope = sseData({ type: "MissingSessionID", error: { message: "x" } });
    for (const first of [
      "\uFEFF" + sseData({ error: { type: "overloaded", message: "x" } }),
      "\uFEFFevent: error\n" + sseData({ type: "overloaded", message: "x" }),
    ]) {
      const { transport } = goSetup([{ sse: [": prelude\n" + first + laterEnvelope] }]);
      expect((await streamError(transport, goRequest())).code).toBe("internal");
    }
    const exact = goSetup([{ sse: [": prelude\n\uFEFF" + laterEnvelope] }]);
    expect((await streamError(exact.transport, goRequest())).code).toBe("configuration");
    const doubleBom = goSetup([{ sse: [
      "\uFEFF\uFEFF" + sseData({ error: { type: "overloaded", message: "x" } }) + laterEnvelope,
    ] }]);
    expect((await streamError(doubleBom.transport, goRequest())).code).toBe("configuration");
    const httpBom = goSetup([{ status: 400, text: "\uFEFF" + JSON.stringify({
      type: "MissingSessionID", error: { message: "x" },
    }), headers: { "content-type": "application/json" } }]);
    expect(await completeError(httpBom.transport, goRequest())).toMatchObject({ code: "configuration", status: 400 });
  });

  it("reports the exact diagnostic before the prompt-cache compatibility retry (complete and stream)", async () => {
    const body = { type: "MissingSessionID", error: cacheRejection };
    const complete = goSetup([{ status: 400, json: body }]);
    expect(await completeError(complete.transport, goRequest("cache-abc"))).toMatchObject({ code: "configuration", status: 400 });
    expect(complete.recording.requests).toHaveLength(1);

    const stream = goSetup([{ status: 400, json: body }]);
    expect(await streamError(stream.transport, goRequest("cache-abc"))).toMatchObject({ code: "configuration", status: 400 });
    expect(stream.recording.requests).toHaveLength(1);
  });

  it("keeps the generic prompt-cache compatibility retry for Go without the identifier and for other kinds", async () => {
    const plain = goSetup([{ status: 400, json: { error: cacheRejection } }, completionResponse()]);
    expect((await plain.transport.complete(goRequest("cache-abc"))).text).toBe("Hello");
    expect(plain.recording.requests).toHaveLength(2);
    expect(bodyOf(requestAt(plain.recording.requests, 1)).prompt_cache_key).toBeUndefined();

    const twoDeep = goSetup([
      { status: 400, json: { error: { ...cacheRejection, error: { type: "MissingSessionID" } } } },
      completionResponse(),
    ]);
    expect((await twoDeep.transport.complete(goRequest("cache-abc"))).text).toBe("Hello");
    expect(twoDeep.recording.requests).toHaveLength(2);

    const otherKind = goSetup(
      [{ status: 400, json: { type: "MissingSessionID", error: cacheRejection } }, sseResponse(streamChunk({ content: "ok" }, "stop"))],
      "openai-compatible",
    );
    expect(textOf(await collect(otherKind.transport.stream(goRequest("cache-abc"))))).toBe("ok");
    expect(otherKind.recording.requests).toHaveLength(2);

    const goStream = goSetup([{ status: 400, json: { error: cacheRejection } }, sseResponse(streamChunk({ content: "ok" }, "stop"))]);
    expect(textOf(await collect(goStream.transport.stream(goRequest("cache-abc"))))).toBe("ok");
    expect(goStream.recording.requests).toHaveLength(2);
  });
});
