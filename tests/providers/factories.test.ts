import { afterEach, describe, expect, it, vi } from "vitest";

import { providerId } from "../../src/config.js";
import { KerfError } from "../../src/errors.js";
import {
  anthropic,
  createRuntimeProvider,
  custom,
  lmstudio,
  openai,
  openaiCompatible,
  opencodeGo,
} from "../../src/providers/index.js";
import type { StreamEvent, Transport } from "../../src/types.js";
import type { CompletionRequest, ProviderConfig, Route } from "../../src/types.js";
import { createRecordingFetch } from "../helpers/fetch.js";
import type { RecordedRequest, SyntheticResponse } from "../helpers/fetch.js";

function requestAt(requests: readonly RecordedRequest[], index: number): RecordedRequest {
  const request = requests[index];
  if (request === undefined) {
    throw new Error(`missing recorded request at index ${index}`);
  }
  return request;
}

function chatCompletionResponse(): SyntheticResponse {
  return {
    json: {
      id: "chatcmpl-test",
      object: "chat.completion",
      created: 1,
      model: "gpt-test",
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

function anthropicMessageResponse(): SyntheticResponse {
  return {
    json: {
      id: "msg_test",
      type: "message",
      role: "assistant",
      model: "claude-test",
      content: [{ type: "text", text: "Hello" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 3, output_tokens: 2 },
    },
  };
}

function stubTransport(): Transport {
  return {
    async complete() {
      return {
        route: { provider: "custom-provider", model: "custom-model" },
        text: "",
        toolCalls: [],
        finishReason: "stop",
      };
    },
    stream(): AsyncIterable<StreamEvent> {
      throw new KerfError("internal");
    },
  };
}

async function complete(route: Route, transport: Transport): Promise<void> {
  const request: CompletionRequest = { messages: [{ role: "user", content: "hello" }] };
  await transport.complete({
    route,
    request,
    signal: new AbortController().signal,
    headers: {},
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("provider factories", () => {
  it("returns canonical default provider ids", () => {
    const transport = stubTransport();
    const cases: readonly { config: ProviderConfig; expectedId: string }[] = [
      { config: opencodeGo({ defaultModel: "deepseek-v4.1-flash" }), expectedId: "opencode-go" },
      { config: openai({ defaultModel: "gpt-test" }), expectedId: "openai" },
      { config: anthropic({ defaultModel: "claude-test" }), expectedId: "anthropic" },
      {
        config: openaiCompatible({ defaultModel: "compatible-test", baseURL: "https://compatible.invalid/v1" }),
        expectedId: "openai-compatible",
      },
      { config: lmstudio({ defaultModel: "local-model" }), expectedId: "lmstudio" },
      {
        config: custom({ id: "custom-provider", defaultModel: "custom-model", transport }),
        expectedId: "custom-provider",
      },
    ];

    for (const entry of cases) {
      expect(providerId(entry.config)).toBe(entry.expectedId);
      expect(createRuntimeProvider(entry.config).id).toBe(entry.expectedId);
    }
  });

  it("returns the exact discriminated configuration", () => {
    const transport = stubTransport();

    expect(opencodeGo({ defaultModel: "deepseek-v4.1-flash" })).toMatchObject({
      kind: "opencode-go",
      defaultModel: "deepseek-v4.1-flash",
    });
    expect(openai({ defaultModel: "gpt-test" })).toMatchObject({
      kind: "openai",
      defaultModel: "gpt-test",
    });
    expect(anthropic({ defaultModel: "claude-test" })).toMatchObject({
      kind: "anthropic",
      defaultModel: "claude-test",
    });
    expect(
      openaiCompatible({ defaultModel: "compatible-test", baseURL: "https://compatible.invalid/v1" }),
    ).toMatchObject({
      kind: "openai-compatible",
      defaultModel: "compatible-test",
      baseURL: "https://compatible.invalid/v1",
    });
    expect(lmstudio({ defaultModel: "local-model" })).toMatchObject({
      kind: "openai-compatible",
      defaultModel: "local-model",
    });

    const customConfig = custom({
      id: "custom-provider",
      defaultModel: "custom-model",
      transport,
    });
    expect(customConfig.kind).toBe("custom");
    expect(customConfig.transport).toBe(transport);
  });

  it("respects explicit provider ids", () => {
    const transport = stubTransport();

    expect(openai({ id: "work-openai", defaultModel: "gpt-test" }).id).toBe("work-openai");
    expect(openaiCompatible({
      id: "work-compatible",
      defaultModel: "compatible-test",
      baseURL: "https://compatible.invalid/v1",
    }).id).toBe("work-compatible");
    expect(lmstudio({ id: "work-lmstudio", defaultModel: "local-model" }).id).toBe(
      "work-lmstudio",
    );
    expect(custom({ id: "custom-provider", defaultModel: "custom-model", transport }).id).toBe(
      "custom-provider",
    );

    const runtime = createRuntimeProvider(
      openai({ id: "work-openai", defaultModel: "gpt-test" }),
    );
    expect(runtime.id).toBe("work-openai");
  });

  it("defaults lmstudio to the local endpoint", () => {
    expect(lmstudio({ defaultModel: "local-model" }).baseURL).toBe("http://127.0.0.1:1234/v1");
  });

  it("honors an explicit lmstudio base URL", () => {
    const config = lmstudio({ defaultModel: "local-model", baseURL: "http://127.0.0.1:8080/v1" });

    expect(config.baseURL).toBe("http://127.0.0.1:8080/v1");
  });

  it("preserves caller-defined compatible base URLs", () => {
    const config = openaiCompatible({
      defaultModel: "compatible-test",
      baseURL: "https://compatible.invalid/custom/v1",
      apiKey: "local-key",
    });

    expect(config.baseURL).toBe("https://compatible.invalid/custom/v1");
    expect(config.apiKey).toBe("local-key");
  });

  it("returns the caller transport for custom providers", async () => {
    const transport = stubTransport();
    const runtime = createRuntimeProvider(
      custom({ id: "custom-provider", defaultModel: "custom-model", transport }),
    );

    await expect(runtime.isConfigured()).resolves.toBe(true);
    await expect(
      runtime.transportFor({ provider: "custom-provider", model: "custom-model" }),
    ).resolves.toBe(transport);
  });

  it("uses the standard OpenAI endpoint by default", async () => {
    const recording = createRecordingFetch([chatCompletionResponse()]);
    const runtime = createRuntimeProvider(
      openai({ defaultModel: "gpt-test", apiKey: "key", fetch: recording.fetch }),
    );

    const route: Route = { provider: "openai", model: "gpt-test" };
    const transport = await runtime.transportFor(route);
    await complete(route, transport);

    expect(requestAt(recording.requests, 0).url).toBe(
      "https://api.openai.com/v1/chat/completions",
    );
    recording.assertExhausted();
  });

  it("uses the standard Anthropic endpoint by default", async () => {
    const recording = createRecordingFetch([anthropicMessageResponse()]);
    const runtime = createRuntimeProvider(
      anthropic({ defaultModel: "claude-test", apiKey: "key", fetch: recording.fetch }),
    );

    const route: Route = { provider: "anthropic", model: "claude-test" };
    const transport = await runtime.transportFor(route);
    await complete(route, transport);

    expect(requestAt(recording.requests, 0).url).toBe("https://api.anthropic.com/v1/messages");
    recording.assertExhausted();
  });

  it("throws an auth error when cloud providers lack credentials", async () => {
    const prevOpenAI = process.env.OPENAI_API_KEY;
    const prevAnthropic = process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;

    try {
      const openaiRuntime = createRuntimeProvider(openai({ defaultModel: "gpt-test" }));
      const anthropicRuntime = createRuntimeProvider(anthropic({ defaultModel: "claude-test" }));

      await expect(
        openaiRuntime.transportFor({ provider: "openai", model: "gpt-test" }),
      ).rejects.toMatchObject({ code: "auth", route: { provider: "openai", model: "gpt-test" } });
      await expect(
        anthropicRuntime.transportFor({ provider: "anthropic", model: "claude-test" }),
      ).rejects.toMatchObject({
        code: "auth",
        route: { provider: "anthropic", model: "claude-test" },
      });
    } finally {
      if (prevOpenAI !== undefined) {
        process.env.OPENAI_API_KEY = prevOpenAI;
      }
      if (prevAnthropic !== undefined) {
        process.env.ANTHROPIC_API_KEY = prevAnthropic;
      }
    }
  });

  it("forwards sanitized provider headers, models, and anthropicVersion to transports", async () => {
    const recording = createRecordingFetch([anthropicMessageResponse()]);
    const runtime = createRuntimeProvider(
      anthropic({
        defaultModel: "claude-test",
        apiKey: "key",
        anthropicVersion: "2024-01-01",
        headers: {
          "X-Custom-Header": "custom-value",
          "x-opencode-session": "should-be-stripped",
        },
        models: [{ id: "claude-test", name: "Claude Test" }],
        fetch: recording.fetch,
      }),
    );

    const route: Route = { provider: "anthropic", model: "claude-test" };
    const transport = await runtime.transportFor(route);
    await complete(route, transport);

    const recorded = requestAt(recording.requests, 0);
    expect(recorded.headers["x-custom-header"]).toBe("custom-value");
    expect(recorded.headers["anthropic-version"]).toBe("2024-01-01");
    expect(recorded.headers["x-opencode-session"]).toBeUndefined();
    recording.assertExhausted();
  });

  it("uses the provider fetch for listModels and probe", async () => {
    const recording = createRecordingFetch([
      { json: { data: [{ id: "claude-test" }] } },
      { json: { data: [] } },
    ]);
    const runtime = createRuntimeProvider(
      anthropic({ defaultModel: "claude-test", apiKey: "key", fetch: recording.fetch }),
    );

    const route: Route = { provider: "anthropic", model: "claude-test" };
    const transport = await runtime.transportFor(route);

    if (transport.listModels === undefined) {
      throw new Error("runtime transport does not implement listModels");
    }
    if (transport.probe === undefined) {
      throw new Error("runtime transport does not implement probe");
    }

    const models = await transport.listModels({ signal: new AbortController().signal });
    expect(models.map((model) => model.id)).toEqual(["claude-test"]);

    const health = await transport.probe({ signal: new AbortController().signal });
    expect(health).toBe("ready");

    expect(recording.requests).toHaveLength(2);
    for (const request of recording.requests) {
      expect(request.url).toBe("https://api.anthropic.com/v1/models");
    }
    recording.assertExhausted();
  });

  it("creates configurations and runtimes without HTTP requests", async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error("unexpected network request");
    });
    vi.stubGlobal("fetch", fetchSpy);

    const transport = stubTransport();
    const configs: readonly ProviderConfig[] = [
      opencodeGo({ defaultModel: "deepseek-v4.1-flash" }),
      openai({ defaultModel: "gpt-test" }),
      anthropic({ defaultModel: "claude-test" }),
      openaiCompatible({ defaultModel: "compatible-test", baseURL: "https://compatible.invalid/v1" }),
      lmstudio({ defaultModel: "local-model" }),
      custom({ id: "custom-provider", defaultModel: "custom-model", transport }),
    ];

    for (const config of configs) {
      const runtime = createRuntimeProvider(config);
      expect(runtime.id).toBe(providerId(config));
    }

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
