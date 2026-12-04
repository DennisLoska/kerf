import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { KerfError } from "../../src/errors.js";
import { opencodeGo, resolveOpenCodeProtocol } from "../../src/providers/opencode-go.js";
import {
  anthropic,
  createRuntimeProvider,
  lmstudio,
  openai,
} from "../../src/providers/index.js";
import type { RuntimeProvider } from "../../src/providers/index.js";
import type { OpenCodeGoConfig, Route } from "../../src/types.js";
import { createRecordingFetch } from "../helpers/fetch.js";
import type { RecordedRequest, RecordingFetch, SyntheticResponse } from "../helpers/fetch.js";

const OPENAI_BASEURL = "https://opencode.ai/inference/go/openai/v1";
const ANTHROPIC_BASEURL = "https://opencode.ai/inference/go/anthropic/v1";
const API_KEY = "synthetic-key";

let savedOpenCodeKey: string | undefined;

function routeFor(model: string): Route {
  return { provider: "opencode-go", model };
}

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
      model: "deepseek-v4.1-flash",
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
      model: "claude-haiku-5-5",
      content: [{ type: "text", text: "Hello" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 3, output_tokens: 2 },
    },
  };
}

function openCodeHarness(
  defaults: Omit<OpenCodeGoConfig, "kind">,
  responses: readonly SyntheticResponse[],
): { runtime: RuntimeProvider; recording: RecordingFetch } {
  const recording = createRecordingFetch(responses);
  const runtime = createRuntimeProvider(
    opencodeGo({ apiKey: API_KEY, fetch: recording.fetch, ...defaults }),
  );
  return { runtime, recording };
}

async function complete(
  runtime: RuntimeProvider,
  route: Route,
  options?: { session?: string },
): Promise<void> {
  const transport = await runtime.transportFor(route, options);
  await transport.complete({
    route,
    request: { messages: [{ role: "user", content: "hello" }] },
    signal: new AbortController().signal,
    headers: {},
  });
}

beforeEach(() => {
  savedOpenCodeKey = process.env.OPENCODE_API_KEY;
  delete process.env.OPENCODE_API_KEY;
});

afterEach(() => {
  if (savedOpenCodeKey === undefined) {
    delete process.env.OPENCODE_API_KEY;
  } else {
    process.env.OPENCODE_API_KEY = savedOpenCodeKey;
  }
});

describe("resolveOpenCodeProtocol", () => {
  it("prefers an explicit mapping over the model catalog", () => {
    const config = opencodeGo({
      defaultModel: "claude-test",
      protocols: { "claude-test": "openai-chat" },
      models: [{ id: "claude-test", protocol: "anthropic-messages" }],
    });

    expect(resolveOpenCodeProtocol(config, "claude-test")).toBe("openai-chat");
  });

  it("matches explicit mappings by full or bare model id", () => {
    const config = opencodeGo({
      defaultModel: "claude-test",
      protocols: { "opencode-go/claude-test": "openai-chat" },
    });

    expect(resolveOpenCodeProtocol(config, "claude-test")).toBe("openai-chat");
    expect(resolveOpenCodeProtocol(config, "opencode-go/claude-test")).toBe("openai-chat");
  });

  it("prefers catalog protocols over built-in inference", () => {
    const config = opencodeGo({
      defaultModel: "claude-test",
      models: [{ id: "claude-test", protocol: "openai-chat" }],
    });

    expect(resolveOpenCodeProtocol(config, "claude-test")).toBe("openai-chat");
  });

  it("infers anthropic messages for claude models including namespaced ids", () => {
    const config = opencodeGo({ defaultModel: "claude-haiku-5-5" });

    expect(resolveOpenCodeProtocol(config, "claude-haiku-5-5")).toBe("anthropic-messages");
    expect(resolveOpenCodeProtocol(config, "opencode-go/claude-sonnet-5-5")).toBe(
      "anthropic-messages",
    );
  });

  it("infers openai chat for other models", () => {
    const config = opencodeGo({ defaultModel: "deepseek-v4.1-flash" });

    expect(resolveOpenCodeProtocol(config, "deepseek-v4.1-flash")).toBe("openai-chat");
    expect(resolveOpenCodeProtocol(config, "glm-5")).toBe("openai-chat");
    expect(resolveOpenCodeProtocol(config, "qwen3")).toBe("openai-chat");
  });

  it("rejects unmapped models in strict mode", () => {
    const config = opencodeGo({ defaultModel: "claude-test", strictProtocols: true });

    expect(() => resolveOpenCodeProtocol(config, "claude-test")).toThrow(
      expect.objectContaining({ code: "configuration" }),
    );
  });

  it("accepts mapped models in strict mode", () => {
    const config = opencodeGo({
      defaultModel: "claude-test",
      strictProtocols: true,
      protocols: { "claude-test": "openai-chat" },
    });

    expect(resolveOpenCodeProtocol(config, "claude-test")).toBe("openai-chat");
  });

  it("matches catalog protocol definitions by full or bare model id including custom provider ids", () => {
    const config = opencodeGo({
      id: "work-go",
      defaultModel: "claude-test",
      strictProtocols: true,
      models: [{ id: "opencode-go/claude-test", protocol: "openai-chat" }],
    });

    expect(resolveOpenCodeProtocol(config, "claude-test")).toBe("openai-chat");
    expect(resolveOpenCodeProtocol(config, "work-go/claude-test")).toBe("openai-chat");
    expect(resolveOpenCodeProtocol(config, "opencode-go/claude-test")).toBe("openai-chat");
  });
});

describe("opencode go runtime transport", () => {
  it("routes openai chat models to the Go OpenAI endpoint, never Zen", async () => {
    const { runtime, recording } = openCodeHarness(
      { defaultModel: "deepseek-v4.1-flash" },
      [chatCompletionResponse()],
    );

    await complete(runtime, routeFor("deepseek-v4.1-flash"));

    const request = requestAt(recording.requests, 0);
    expect(request.url).toBe(`${OPENAI_BASEURL}/chat/completions`);
    expect(request.url).not.toContain("/zen/");
    recording.assertExhausted();
  });

  it("routes anthropic models to the Go Anthropic endpoint, never Zen", async () => {
    const { runtime, recording } = openCodeHarness({ defaultModel: "claude-haiku-5-5" }, [
      anthropicMessageResponse(),
    ]);

    await complete(runtime, routeFor("claude-haiku-5-5"));

    const request = requestAt(recording.requests, 0);
    expect(request.url).toBe(`${ANTHROPIC_BASEURL}/messages`);
    expect(request.url).not.toContain("/zen/");
    recording.assertExhausted();
  });

  it("honors an explicit openaiBaseURL override", async () => {
    const { runtime, recording } = openCodeHarness(
      {
        defaultModel: "deepseek-v4.1-flash",
        openaiBaseURL: "https://gateway.invalid/custom/openai/v1",
      },
      [chatCompletionResponse()],
    );

    await complete(runtime, routeFor("deepseek-v4.1-flash"));

    expect(requestAt(recording.requests, 0).url).toBe(
      "https://gateway.invalid/custom/openai/v1/chat/completions",
    );
  });

  it("honors an explicit anthropicBaseURL override", async () => {
    const { runtime, recording } = openCodeHarness(
      {
        defaultModel: "claude-haiku-5-5",
        anthropicBaseURL: "https://gateway.invalid/custom/anthropic/v1",
      },
      [anthropicMessageResponse()],
    );

    await complete(runtime, routeFor("claude-haiku-5-5"));

    expect(requestAt(recording.requests, 0).url).toBe(
      "https://gateway.invalid/custom/anthropic/v1/messages",
    );
  });

  it("sends the request session over the openai chat protocol", async () => {
    const { runtime, recording } = openCodeHarness(
      { defaultModel: "deepseek-v4.1-flash", session: "provider-session" },
      [chatCompletionResponse()],
    );

    await complete(runtime, routeFor("deepseek-v4.1-flash"), { session: "request-session" });

    expect(requestAt(recording.requests, 0).headers["x-opencode-session"]).toBe(
      "request-session",
    );
  });

  it("sends the request session over the anthropic messages protocol", async () => {
    const { runtime, recording } = openCodeHarness(
      { defaultModel: "claude-haiku-5-5", session: "provider-session" },
      [anthropicMessageResponse()],
    );

    await complete(runtime, routeFor("claude-haiku-5-5"), { session: "request-session" });

    expect(requestAt(recording.requests, 0).headers["x-opencode-session"]).toBe(
      "request-session",
    );
  });

  it("falls back to the provider session", async () => {
    const { runtime, recording } = openCodeHarness(
      { defaultModel: "deepseek-v4.1-flash", session: "provider-session" },
      [chatCompletionResponse()],
    );

    await complete(runtime, routeFor("deepseek-v4.1-flash"));

    expect(requestAt(recording.requests, 0).headers["x-opencode-session"]).toBe(
      "provider-session",
    );
  });

  it("does not send a session header when none is configured", async () => {
    const { runtime, recording } = openCodeHarness({ defaultModel: "deepseek-v4.1-flash" }, [
      chatCompletionResponse(),
    ]);

    await complete(runtime, routeFor("deepseek-v4.1-flash"));

    expect(requestAt(recording.requests, 0).headers["x-opencode-session"]).toBeUndefined();
  });

  it("uses the configured fetch for both protocols", async () => {
    const chat = openCodeHarness({ defaultModel: "deepseek-v4.1-flash" }, [
      chatCompletionResponse(),
    ]);
    await complete(chat.runtime, routeFor("deepseek-v4.1-flash"));

    const messages = openCodeHarness({ defaultModel: "claude-haiku-5-5" }, [
      anthropicMessageResponse(),
    ]);
    await complete(messages.runtime, routeFor("claude-haiku-5-5"));

    expect(chat.recording.requests).toHaveLength(1);
    expect(messages.recording.requests).toHaveLength(1);
  });

  it("throws an auth error when no credential resolves", async () => {
    const directory = await mkdtemp(join(tmpdir(), "kerf-providers-"));
    const authFile = join(directory, "missing.json");

    try {
      const runtime = createRuntimeProvider(
        opencodeGo({ defaultModel: "deepseek-v4.1-flash", authFile }),
      );

      const outcome = await runtime
        .transportFor(routeFor("deepseek-v4.1-flash"))
        .catch((error: unknown) => error);

      expect(outcome).toBeInstanceOf(KerfError);
      expect((outcome as KerfError).code).toBe("auth");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("never forwards the session header to the openai provider", async () => {
    const recording = createRecordingFetch([chatCompletionResponse()]);
    const runtime = createRuntimeProvider(
      openai({ defaultModel: "gpt-test", apiKey: "key", fetch: recording.fetch }),
    );

    await complete(runtime, { provider: "openai", model: "gpt-test" }, { session: "request-session" });

    expect(requestAt(recording.requests, 0).headers["x-opencode-session"]).toBeUndefined();
  });

  it("never forwards the session header to the anthropic provider", async () => {
    const recording = createRecordingFetch([anthropicMessageResponse()]);
    const runtime = createRuntimeProvider(
      anthropic({
        defaultModel: "claude-test",
        apiKey: "key",
        baseURL: "https://anthropic.invalid/v1",
        fetch: recording.fetch,
      }),
    );

    await complete(
      runtime,
      { provider: "anthropic", model: "claude-test" },
      { session: "request-session" },
    );

    expect(requestAt(recording.requests, 0).headers["x-opencode-session"]).toBeUndefined();
  });

  it("never forwards the session header to the lmstudio provider", async () => {
    const recording = createRecordingFetch([chatCompletionResponse()]);
    const runtime = createRuntimeProvider(
      lmstudio({ defaultModel: "local-model", fetch: recording.fetch }),
    );

    await complete(
      runtime,
      { provider: "lmstudio", model: "local-model" },
      { session: "request-session" },
    );

    expect(requestAt(recording.requests, 0).headers["x-opencode-session"]).toBeUndefined();
  });
});
