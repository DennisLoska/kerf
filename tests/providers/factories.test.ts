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

const AMBIENT_OPENAI_ENV_KEYS = [
  "OPENAI_API_KEY",
  "OPENAI_ADMIN_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_CUSTOM_HEADERS",
  "OPENAI_LOG",
  "OPENAI_ORG_ID",
  "OPENAI_PROJECT_ID",
  "OPENAI_WEBHOOK_SECRET",
] as const;

const savedAmbientOpenAIEnv = new Map<string, string | undefined>();

function setAmbientOpenAIEnv(overrides: Readonly<Record<string, string>>): void {
  for (const key of AMBIENT_OPENAI_ENV_KEYS) {
    if (!savedAmbientOpenAIEnv.has(key)) {
      savedAmbientOpenAIEnv.set(key, process.env[key]);
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    process.env[key] = value;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  for (const [key, value] of savedAmbientOpenAIEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  savedAmbientOpenAIEnv.clear();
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

  it("blocks ambient JSON OPENAI_CUSTOM_HEADERS and other OPENAI_* env vars across providers", async () => {
    const ambientCustomHeaders = JSON.stringify({
      "X-Ambient": "leak",
      Authorization: "Bearer ambient-leak",
    });
    setAmbientOpenAIEnv({
      OPENAI_API_KEY: "sk-ambient-openai",
      OPENAI_ADMIN_KEY: "sk-ambient-admin",
      OPENAI_BASE_URL: "https://ambient-openai.invalid/v1",
      OPENAI_CUSTOM_HEADERS: ambientCustomHeaders,
      OPENAI_LOG: "debug",
      OPENAI_ORG_ID: "org-ambient",
      OPENAI_PROJECT_ID: "proj-ambient",
      OPENAI_WEBHOOK_SECRET: "whsec-ambient",
    });

    const cases: readonly {
      config: (fetch: typeof globalThis.fetch) => ProviderConfig;
      route: Route;
      expectedUrl: string;
      expectedAuth: string;
    }[] = [
      {
        config: (fetch) =>
          lmstudio({
            defaultModel: "local-model",
            headers: { "X-Kerf-Header": "lmstudio-ok" },
            fetch,
          }),
        route: { provider: "lmstudio", model: "local-model" },
        expectedUrl: "http://127.0.0.1:1234/v1/chat/completions",
        expectedAuth: "Bearer local",
      },
      {
        config: (fetch) =>
          openaiCompatible({
            defaultModel: "compatible-test",
            baseURL: "https://compatible.invalid/v1",
            apiKey: "compat-key",
            headers: { "X-Kerf-Header": "compat-ok" },
            fetch,
          }),
        route: { provider: "openai-compatible", model: "compatible-test" },
        expectedUrl: "https://compatible.invalid/v1/chat/completions",
        expectedAuth: "Bearer compat-key",
      },
      {
        config: (fetch) =>
          opencodeGo({
            defaultModel: "deepseek-v4.1-flash",
            apiKey: "go-key",
            headers: { "X-Kerf-Header": "go-ok" },
            fetch,
          }),
        route: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
        expectedUrl: "https://opencode.ai/inference/go/openai/v1/chat/completions",
        expectedAuth: "Bearer go-key",
      },
    ];

    for (const entry of cases) {
      const recording = createRecordingFetch([chatCompletionResponse()]);
      const runtime = createRuntimeProvider(entry.config(recording.fetch));
      const transport = await runtime.transportFor(entry.route);
      await complete(entry.route, transport);

      const recorded = requestAt(recording.requests, 0);
      expect(recorded.url).toBe(entry.expectedUrl);
      expect(recorded.headers.authorization).toBe(entry.expectedAuth);
      expect(recorded.headers["x-ambient"]).toBeUndefined();
      expect(recorded.headers["openai-organization"]).toBeUndefined();
      expect(recorded.headers["openai-project"]).toBeUndefined();
      for (const value of Object.values(recorded.headers)) {
        expect(value).not.toContain("ambient-leak");
        expect(value).not.toContain("sk-ambient-openai");
      }
      expect(recorded.headers["x-kerf-header"]).toBeDefined();
      expect(process.env.OPENAI_CUSTOM_HEADERS).toBe(ambientCustomHeaders);
      recording.assertExhausted();
    }
  });

  it("blocks header-line OPENAI_CUSTOM_HEADERS from leaking or overriding auth and configured headers", async () => {
    const ambientCustomHeaders = [
      "X-Ambient: leak",
      "Authorization: Bearer ambient-leak",
      "X-Kerf-Header: ambient-override",
    ].join("\n");
    setAmbientOpenAIEnv({
      OPENAI_CUSTOM_HEADERS: ambientCustomHeaders,
      OPENAI_ORG_ID: "org-ambient",
      OPENAI_PROJECT_ID: "proj-ambient",
    });

    const cases: readonly {
      config: (fetch: typeof globalThis.fetch) => ProviderConfig;
      route: Route;
      expectedAuth: string;
      expectedKerfHeader: string;
    }[] = [
      {
        config: (fetch) =>
          lmstudio({
            defaultModel: "local-model",
            headers: { "X-Kerf-Header": "lmstudio-wins" },
            fetch,
          }),
        route: { provider: "lmstudio", model: "local-model" },
        expectedAuth: "Bearer local",
        expectedKerfHeader: "lmstudio-wins",
      },
      {
        config: (fetch) =>
          openaiCompatible({
            defaultModel: "compatible-test",
            baseURL: "https://compatible.invalid/v1",
            apiKey: "compat-key",
            headers: { "X-Kerf-Header": "compat-wins" },
            fetch,
          }),
        route: { provider: "openai-compatible", model: "compatible-test" },
        expectedAuth: "Bearer compat-key",
        expectedKerfHeader: "compat-wins",
      },
      {
        config: (fetch) =>
          opencodeGo({
            defaultModel: "deepseek-v4.1-flash",
            apiKey: "go-key",
            headers: { "X-Kerf-Header": "go-wins" },
            fetch,
          }),
        route: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
        expectedAuth: "Bearer go-key",
        expectedKerfHeader: "go-wins",
      },
    ];

    for (const entry of cases) {
      const recording = createRecordingFetch([chatCompletionResponse()]);
      const runtime = createRuntimeProvider(entry.config(recording.fetch));
      const transport = await runtime.transportFor(entry.route);
      await complete(entry.route, transport);

      const recorded = requestAt(recording.requests, 0);
      expect(recorded.headers.authorization).toBe(entry.expectedAuth);
      expect(recorded.headers["x-ambient"]).toBeUndefined();
      expect(recorded.headers["x-kerf-header"]).toBe(entry.expectedKerfHeader);
      expect(recorded.headers["openai-organization"]).toBeUndefined();
      expect(recorded.headers["openai-project"]).toBeUndefined();
      expect(process.env.OPENAI_CUSTOM_HEADERS).toBe(ambientCustomHeaders);
      recording.assertExhausted();
    }
  });
});
