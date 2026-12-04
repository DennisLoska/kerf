import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  anthropic,
  createRouter,
  fileCooldownStore,
  openai,
  opencodeGo,
} from "../../src/index.js";
import type { StreamEvent } from "../../src/index.js";
import { createRecordingFetch, sseData } from "../helpers/fetch.js";

const OPENCODE_KEY = "ocg-telos-key";
const OPENAI_KEY = "oai-telos-key";
const ANTHROPIC_KEY = "ant-telos-key";
const OPENCODE_SESSION = "telos-session-abc";

function openAiCompletionJson(content: string, model: string): unknown {
  return {
    id: "chatcmpl-telos",
    object: "chat.completion",
    created: 1_700_000_000,
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 },
  };
}

function anthropicCompletionJson(text: string, model: string): unknown {
  return {
    id: "msg-telos",
    type: "message",
    role: "assistant",
    model,
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    usage: { input_tokens: 50, output_tokens: 20 },
  };
}

function buildTelosRouter(fetchImpl: typeof globalThis.fetch, cooldownFilePath: string) {
  return createRouter({
    cooldowns: fileCooldownStore({ path: cooldownFilePath }),
    providers: [
      opencodeGo({
        apiKey: OPENCODE_KEY,
        defaultModel: "deepseek-v4.1-flash",
        allow: ["deepseek-v4.1-flash", "claude-haiku-5-5"],
        protocols: {
          "deepseek-v4.1-flash": "openai-chat",
          "claude-haiku-5-5": "anthropic-messages",
        },
        session: OPENCODE_SESSION,
        fetch: fetchImpl,
      }),
      openai({
        apiKey: OPENAI_KEY,
        defaultModel: "gpt-6-luna",
        allow: ["gpt-6-luna", "gpt-6.2-sol"],
        fetch: fetchImpl,
      }),
      anthropic({
        apiKey: ANTHROPIC_KEY,
        defaultModel: "claude-haiku-5-5",
        allow: ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"],
        fetch: fetchImpl,
      }),
    ],
  });
}

describe("consumer contract: telos", () => {
  const tempDirs: string[] = [];

  async function createCooldownPath(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "kerf-telos-"));
    tempDirs.push(dir);
    return join(dir, "cooldowns.json");
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("shares fileCooldownStore across two independent Router instances so the second skips exhausted OpenCode Go", async () => {
    const cooldownPath = await createCooldownPath();

    const fetch1 = createRecordingFetch([
      {
        status: 429,
        headers: { "retry-after": "300" },
        json: { error: { type: "rate_limit_error", message: "subscription quota reached" } },
      },
      { json: openAiCompletionJson("fallback from router 1", "gpt-6-luna") },
    ]);

    const fetch2 = createRecordingFetch([
      { json: openAiCompletionJson("direct secondary from router 2", "gpt-6-luna") },
    ]);

    const router1 = buildTelosRouter(fetch1.fetch, cooldownPath);
    const firstResult = await router1.complete({
      messages: [{ role: "user", content: "Generate b-roll prompt 1" }],
    });

    expect(firstResult.route).toEqual({ provider: "openai", model: "gpt-6-luna" });
    expect(firstResult.text).toBe("fallback from router 1");
    expect(fetch1.requests).toHaveLength(2);
    expect(fetch1.requests[0]?.url).toBe("https://opencode.ai/inference/go/openai/v1/chat/completions");
    expect(fetch1.requests[0]?.headers["x-opencode-session"]).toBe(OPENCODE_SESSION);
    expect(fetch1.requests[1]?.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(fetch1.requests[1]?.headers["x-opencode-session"]).toBeUndefined();
    fetch1.assertExhausted();

    // Second completely separate Router instance sharing the same fileCooldownStore.
    const router2 = buildTelosRouter(fetch2.fetch, cooldownPath);
    const secondResult = await router2.complete({
      messages: [{ role: "user", content: "Generate b-roll prompt 2" }],
    });

    expect(secondResult.route).toEqual({ provider: "openai", model: "gpt-6-luna" });
    expect(secondResult.text).toBe("direct secondary from router 2");
    // OpenCode Go was skipped completely — only OpenAI was called.
    expect(fetch2.requests).toHaveLength(1);
    expect(fetch2.requests[0]?.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(fetch2.requests[0]?.headers["x-opencode-session"]).toBeUndefined();
    fetch2.assertExhausted();
  });

  it("preserves base64 images, URL images, and base64 PDF files across both OpenCode Go protocols", async () => {
    const cooldownPath = await createCooldownPath();
    const recording = createRecordingFetch([
      { json: openAiCompletionJson("analyzed via openai-chat", "deepseek-v4.1-flash") },
      { json: anthropicCompletionJson("analyzed via anthropic-messages", "claude-haiku-5-5") },
    ]);

    const router = buildTelosRouter(recording.fetch, cooldownPath);
    const multimodalMessages = [
      {
        role: "user" as const,
        content: [
          { type: "text" as const, text: "Compare these storyboard frames and brief." },
          {
            type: "image" as const,
            source: { type: "base64" as const, data: "iVBORw0KGgoAAAANSUhEUg==" },
            mediaType: "image/png",
          },
          {
            type: "image" as const,
            source: { type: "url" as const, url: "https://cdn.example.test/frame-2.jpg" },
            mediaType: "image/jpeg",
          },
          {
            type: "file" as const,
            source: { type: "base64" as const, data: "JVBERi0xLjQK" },
            mediaType: "application/pdf",
            filename: "brief.pdf",
          },
        ],
      },
    ];

    const openaiProto = await router.complete({
      provider: "opencode-go",
      model: "deepseek-v4.1-flash",
      messages: multimodalMessages,
    });
    expect(openaiProto.text).toBe("analyzed via openai-chat");

    const anthropicProto = await router.complete({
      provider: "opencode-go",
      model: "claude-haiku-5-5",
      messages: multimodalMessages,
    });
    expect(anthropicProto.text).toBe("analyzed via anthropic-messages");

    // Verify OpenAI Chat wire normalization
    const openaiReq = recording.requests[0]!;
    expect(openaiReq.url).toBe("https://opencode.ai/inference/go/openai/v1/chat/completions");
    expect(openaiReq.headers["x-opencode-session"]).toBe(OPENCODE_SESSION);
    const openaiBody = openaiReq.body as {
      messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
    };
    expect(openaiBody.messages[0]?.content).toEqual([
      { type: "text", text: "Compare these storyboard frames and brief." },
      {
        type: "image_url",
        image_url: { url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==" },
      },
      {
        type: "image_url",
        image_url: { url: "https://cdn.example.test/frame-2.jpg" },
      },
      {
        type: "file",
        file: {
          file_data: "data:application/pdf;base64,JVBERi0xLjQK",
          filename: "brief.pdf",
        },
      },
    ]);

    // Verify Anthropic Messages wire normalization via OpenCode Go's /inference/go/anthropic/v1
    const anthropicReq = recording.requests[1]!;
    expect(anthropicReq.url).toBe("https://opencode.ai/inference/go/anthropic/v1/messages");
    expect(anthropicReq.headers["x-opencode-session"]).toBe(OPENCODE_SESSION);
    expect(anthropicReq.headers["x-api-key"]).toBe(OPENCODE_KEY);
    const anthropicBody = anthropicReq.body as {
      messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
    };
    expect(anthropicBody.messages[0]?.content).toEqual([
      { type: "text", text: "Compare these storyboard frames and brief." },
      {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: "iVBORw0KGgoAAAANSUhEUg==",
        },
      },
      {
        type: "image",
        source: {
          type: "url",
          url: "https://cdn.example.test/frame-2.jpg",
        },
      },
      {
        type: "document",
        source: {
          type: "base64",
          media_type: "application/pdf",
          data: "JVBERi0xLjQK",
        },
        title: "brief.pdf",
      },
    ]);

    recording.assertExhausted();
  });

  it("strips <think> reasoning during streaming while keeping reasoning-activity and usage consistent", async () => {
    const cooldownPath = await createCooldownPath();
    const recording = createRecordingFetch([
      {
        sse: [
          sseData({
            id: "chunk-1",
            object: "chat.completion.chunk",
            created: 1_700_000_000,
            model: "deepseek-v4.1-flash",
            choices: [{ index: 0, delta: { role: "assistant", content: "<thi" }, finish_reason: null }],
          }),
          sseData({
            id: "chunk-2",
            object: "chat.completion.chunk",
            created: 1_700_000_000,
            model: "deepseek-v4.1-flash",
            choices: [{ index: 0, delta: { content: "nk>hidden chain of thought" }, finish_reason: null }],
          }),
          sseData({
            id: "chunk-3",
            object: "chat.completion.chunk",
            created: 1_700_000_000,
            model: "deepseek-v4.1-flash",
            choices: [{ index: 0, delta: { content: "</think>Clean visual " }, finish_reason: null }],
          }),
          sseData({
            id: "chunk-4",
            object: "chat.completion.chunk",
            created: 1_700_000_000,
            model: "deepseek-v4.1-flash",
            choices: [{ index: 0, delta: { content: "prompt." }, finish_reason: "stop" }],
          }),
          sseData({
            id: "chunk-5",
            object: "chat.completion.chunk",
            created: 1_700_000_000,
            model: "deepseek-v4.1-flash",
            choices: [],
            usage: {
              prompt_tokens: 120,
              completion_tokens: 45,
              total_tokens: 165,
              completion_tokens_details: { reasoning_tokens: 30 },
            },
          }),
          sseData("[DONE]"),
        ],
      },
    ]);

    const router = buildTelosRouter(recording.fetch, cooldownPath);
    const events: StreamEvent[] = [];
    for await (const event of router.stream({
      messages: [{ role: "user", content: "Create a b-roll recipe" }],
      reasoning: "strip",
    })) {
      events.push(event);
    }

    expect(events.filter((e) => e.type === "reasoning-delta")).toHaveLength(0);
    expect(
      events.filter(
        (e): e is Extract<StreamEvent, { type: "reasoning-activity" }> =>
          e.type === "reasoning-activity",
      ),
    ).toEqual([
      { type: "reasoning-activity", active: true },
      { type: "reasoning-activity", active: false },
    ]);

    const visibleText = events
      .filter((e): e is Extract<StreamEvent, { type: "text-delta" }> => e.type === "text-delta")
      .map((e) => e.text)
      .join("");
    expect(visibleText).toBe("Clean visual prompt.");

    const finish = events.find(
      (e): e is Extract<StreamEvent, { type: "finish" }> => e.type === "finish",
    );
    expect(finish).toEqual({
      type: "finish",
      route: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      reason: "stop",
      usage: {
        inputTokens: 120,
        outputTokens: 45,
        totalTokens: 165,
        reasoningTokens: 30,
      },
    });
    recording.assertExhausted();
  });

  it("pins explicit UI model overrides cleanly without leaking x-opencode-session", async () => {
    const cooldownPath = await createCooldownPath();
    const recording = createRecordingFetch([
      { json: openAiCompletionJson("sol response", "gpt-6.2-sol") },
      { json: anthropicCompletionJson("sonnet response", "claude-sonnet-5-5") },
      { json: anthropicCompletionJson("opus response", "claude-opus-5-5") },
    ]);

    const router = buildTelosRouter(recording.fetch, cooldownPath);

    const sol = await router.complete({
      provider: "openai",
      model: "gpt-6.2-sol",
      session: "should-not-leak",
      messages: [{ role: "user", content: "Override 1" }],
    });
    const sonnet = await router.complete({
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      session: "should-not-leak",
      messages: [{ role: "user", content: "Override 2" }],
    });
    const opus = await router.complete({
      provider: "anthropic",
      model: "claude-opus-5-5",
      session: "should-not-leak",
      messages: [{ role: "user", content: "Override 3" }],
    });

    expect(sol.route).toEqual({ provider: "openai", model: "gpt-6.2-sol" });
    expect(sonnet.route).toEqual({ provider: "anthropic", model: "claude-sonnet-5-5" });
    expect(opus.route).toEqual({ provider: "anthropic", model: "claude-opus-5-5" });

    expect(recording.requests).toHaveLength(3);
    for (const req of recording.requests) {
      expect(req.headers["x-opencode-session"]).toBeUndefined();
    }
    expect(recording.requests[0]?.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(recording.requests[0]?.headers.authorization).toBe(`Bearer ${OPENAI_KEY}`);
    expect(recording.requests[1]?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(recording.requests[1]?.headers["x-api-key"]).toBe(ANTHROPIC_KEY);
    expect(recording.requests[2]?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(recording.requests[2]?.headers["x-api-key"]).toBe(ANTHROPIC_KEY);
    recording.assertExhausted();
  });
});
