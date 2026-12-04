import { afterEach, describe, expect, it, vi } from "vitest";

import {
  anthropic,
  createRouter,
  kerf,
  KerfError,
  lmstudio,
  ModelNotAllowedError,
  openai,
  openaiCompatible,
  opencodeGo,
  RoutesExhaustedError,
} from "../../src/index.js";
import type { StreamEvent } from "../../src/index.js";
import { createRecordingFetch, sseData } from "../helpers/fetch.js";

const BASHO_USER_AGENT = "basho-security-analyst/1.0";
const BASHO_SESSION = "basho-session-01";
const OPENCODE_KEY = "ocg-basho-test-key";
const OPENAI_KEY = "oai-basho-test-key";
const ANTHROPIC_KEY = "ant-basho-test-key";

const BLOCKED_HOSTS = new Set(["169.254.169.254", "10.0.0.1", "metadata.google.internal"]);

function createSsrfGuardingFetch(inner: typeof globalThis.fetch): {
  fetch: typeof globalThis.fetch;
  inspectedUrls: string[];
} {
  const inspectedUrls: string[] = [];
  const guarded: typeof globalThis.fetch = async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    inspectedUrls.push(rawUrl);
    const parsed = new URL(rawUrl);
    if (BLOCKED_HOSTS.has(parsed.hostname)) {
      throw new KerfError("policy");
    }
    return inner(input, init);
  };
  return { fetch: guarded, inspectedUrls };
}

function openAiCompletionJson(content: string, model: string): unknown {
  return {
    id: "chatcmpl-basho",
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
    usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
  };
}

function anthropicCompletionJson(text: string, model: string): unknown {
  return {
    id: "msg-basho",
    type: "message",
    role: "assistant",
    model,
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    usage: { input_tokens: 15, output_tokens: 9 },
  };
}

function buildBashoRouter(guardedFetch: typeof globalThis.fetch) {
  return kerf()
    .use(
      opencodeGo({
        apiKey: OPENCODE_KEY,
        defaultModel: "deepseek-v4.1-flash",
        allow: ["deepseek-v4.1-flash"],
        session: BASHO_SESSION,
        headers: { "User-Agent": BASHO_USER_AGENT },
        fetch: guardedFetch,
      }),
    )
    .use(
      openai({
        apiKey: OPENAI_KEY,
        defaultModel: "gpt-6-luna",
        allow: ["gpt-6-luna"],
        headers: { "User-Agent": BASHO_USER_AGENT },
        fetch: guardedFetch,
      }),
    )
    .use(
      anthropic({
        apiKey: ANTHROPIC_KEY,
        defaultModel: "claude-haiku-5-5",
        allow: ["claude-haiku-5-5"],
        headers: { "User-Agent": BASHO_USER_AGENT },
        fetch: guardedFetch,
      }),
    )
    .fallback("opencode-go", "openai", "anthropic")
    .build();
}

describe("consumer contract: basho", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("prevents a pinned provider and model from triggering fallback on failure", async () => {
    const recording = createRecordingFetch([
      {
        status: 429,
        headers: { "retry-after": "30" },
        json: { error: { message: "quota exceeded", type: "rate_limit_error" } },
      },
    ]);
    const guard = createSsrfGuardingFetch(recording.fetch);
    const router = buildBashoRouter(guard.fetch);

    await expect(
      router.complete({
        provider: "opencode-go",
        model: "deepseek-v4.1-flash",
        messages: [{ role: "user", content: "Inspect egress policy." }],
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(RoutesExhaustedError);
      const exhausted = error as RoutesExhaustedError;
      expect(exhausted.attempts).toEqual([
        {
          route: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
          outcome: "failed",
          code: "rate_limited",
        },
      ]);
      return true;
    });

    expect(recording.requests).toHaveLength(1);
    expect(recording.requests[0]?.url).toContain("opencode.ai/inference/go/openai/v1");
    recording.assertExhausted();
  });

  it("makes zero HTTP calls on an allowlist violation", async () => {
    const recording = createRecordingFetch([]);
    const guard = createSsrfGuardingFetch(recording.fetch);
    const router = buildBashoRouter(guard.fetch);

    await expect(
      router.complete({
        provider: "openai",
        model: "gpt-6.2-sol",
        messages: [{ role: "user", content: "Should be blocked before fetch." }],
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(ModelNotAllowedError);
      const denied = error as ModelNotAllowedError;
      expect(denied.code).toBe("model_not_allowed");
      expect(denied.route).toEqual({ provider: "openai", model: "gpt-6.2-sol" });
      return true;
    });

    expect(guard.inspectedUrls).toHaveLength(0);
    expect(recording.requests).toHaveLength(0);
  });

  it("routes complete, stream, listModels, and probe through the injected destination-policy fetch", async () => {
    const globalFetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("global fetch must never be called"));

    const ocgRecording = createRecordingFetch([
      { json: openAiCompletionJson("triage complete", "deepseek-v4.1-flash") },
      {
        sse: [
          sseData({
            id: "chunk-1",
            object: "chat.completion.chunk",
            created: 1_700_000_000,
            model: "deepseek-v4.1-flash",
            choices: [{ index: 0, delta: { role: "assistant", content: "alert " }, finish_reason: null }],
          }),
          sseData({
            id: "chunk-2",
            object: "chat.completion.chunk",
            created: 1_700_000_000,
            model: "deepseek-v4.1-flash",
            choices: [{ index: 0, delta: { content: "cleared" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
          }),
          sseData("[DONE]"),
        ],
      },
      { json: { object: "list", data: [{ id: "deepseek-v4.1-flash", object: "model" }] } },
      { json: { object: "list", data: [] } },
    ]);
    const oaiRecording = createRecordingFetch([
      { json: { object: "list", data: [{ id: "gpt-6-luna", object: "model" }] } },
      { json: { object: "list", data: [] } },
    ]);
    const antRecording = createRecordingFetch([
      { json: { data: [{ id: "claude-haiku-5-5", display_name: "Claude Haiku 5.5" }] } },
      { json: { data: [] } },
    ]);

    const ocgGuard = createSsrfGuardingFetch(ocgRecording.fetch);
    const oaiGuard = createSsrfGuardingFetch(oaiRecording.fetch);
    const antGuard = createSsrfGuardingFetch(antRecording.fetch);

    const router = kerf()
      .use(
        opencodeGo({
          apiKey: OPENCODE_KEY,
          defaultModel: "deepseek-v4.1-flash",
          allow: ["deepseek-v4.1-flash"],
          session: BASHO_SESSION,
          headers: { "User-Agent": BASHO_USER_AGENT },
          fetch: ocgGuard.fetch,
        }),
      )
      .use(
        openai({
          apiKey: OPENAI_KEY,
          defaultModel: "gpt-6-luna",
          allow: ["gpt-6-luna"],
          headers: { "User-Agent": BASHO_USER_AGENT },
          fetch: oaiGuard.fetch,
        }),
      )
      .use(
        anthropic({
          apiKey: ANTHROPIC_KEY,
          defaultModel: "claude-haiku-5-5",
          allow: ["claude-haiku-5-5"],
          headers: { "User-Agent": BASHO_USER_AGENT },
          fetch: antGuard.fetch,
        }),
      )
      .fallback("opencode-go", "openai", "anthropic")
      .build();

    const completed = await router.complete({
      messages: [{ role: "user", content: "Summarize findings." }],
    });
    expect(completed.text).toBe("triage complete");
    expect(completed.route).toEqual({ provider: "opencode-go", model: "deepseek-v4.1-flash" });

    const streamed: StreamEvent[] = [];
    for await (const event of router.stream({
      messages: [{ role: "user", content: "Stream findings." }],
    })) {
      streamed.push(event);
    }
    expect(
      streamed
        .filter((e): e is Extract<StreamEvent, { type: "text-delta" }> => e.type === "text-delta")
        .map((e) => e.text)
        .join(""),
    ).toBe("alert cleared");

    const catalog = await router.listModels({ refresh: true });
    expect(catalog.models.map((m) => `${m.provider}:${m.id}`)).toEqual(
      expect.arrayContaining([
        "opencode-go:deepseek-v4.1-flash",
        "openai:gpt-6-luna",
        "anthropic:claude-haiku-5-5",
      ]),
    );

    const status = await router.status({ probe: true });
    expect(status.providers.map((p) => [p.provider, p.health])).toEqual([
      ["opencode-go", "ready"],
      ["openai", "ready"],
      ["anthropic", "ready"],
    ]);

    expect(
      ocgGuard.inspectedUrls.length + oaiGuard.inspectedUrls.length + antGuard.inspectedUrls.length,
    ).toBe(8);
    expect(globalFetchSpy).not.toHaveBeenCalled();
    ocgRecording.assertExhausted();
    oaiRecording.assertExhausted();
    antRecording.assertExhausted();
  });

  it("never bypasses SSRF rejection or falls back when destination-policy fetch rejects a request", async () => {
    const globalFetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("global fetch must never be called"));

    const recording = createRecordingFetch([]);
    const guard = createSsrfGuardingFetch(recording.fetch);

    const router = createRouter({
      providers: [
        opencodeGo({
          apiKey: OPENCODE_KEY,
          defaultModel: "deepseek-v4.1-flash",
          openaiBaseURL: "http://169.254.169.254/latest/meta-data",
          fetch: guard.fetch,
        }),
        openai({
          apiKey: OPENAI_KEY,
          defaultModel: "gpt-6-luna",
          fetch: guard.fetch,
        }),
      ],
    });

    await expect(
      router.complete({
        messages: [{ role: "user", content: "Attempt blocked destination." }],
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(KerfError);
      const kerfError = error as KerfError;
      expect(kerfError.code).toBe("policy");
      return true;
    });

    expect(guard.inspectedUrls).toEqual([
      "http://169.254.169.254/latest/meta-data/chat/completions",
    ]);
    expect(recording.requests).toHaveLength(0);
    expect(globalFetchSpy).not.toHaveBeenCalled();

    // Also verify plain non-KerfError SSRF rejection from custom fetch does not trigger fallback.
    const plainRejectUrls: string[] = [];
    const plainGuardFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      plainRejectUrls.push(url);
      throw new Error("SSRF blocked: private destination");
    };
    const routerWithPlainGuard = createRouter({
      providers: [
        opencodeGo({
          apiKey: OPENCODE_KEY,
          defaultModel: "deepseek-v4.1-flash",
          openaiBaseURL: "http://10.0.0.1/v1",
          fetch: plainGuardFetch,
        }),
        anthropic({
          apiKey: ANTHROPIC_KEY,
          defaultModel: "claude-haiku-5-5",
          fetch: plainGuardFetch,
        }),
      ],
    });

    await expect(
      routerWithPlainGuard.complete({
        messages: [{ role: "user", content: "Blocked by plain Error." }],
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(KerfError);
      expect((error as KerfError).code).toBe("internal");
      return true;
    });
    expect(plainRejectUrls).toEqual(["http://10.0.0.1/v1/chat/completions"]);
  });

  it("returns native and streamed tool calls as data for application-owned handling", async () => {
    const recording = createRecordingFetch([
      // Non-streaming tool call
      {
        json: {
          id: "chatcmpl-tool",
          object: "chat.completion",
          created: 1_700_000_000,
          model: "deepseek-v4.1-flash",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_dns_1",
                    type: "function",
                    function: {
                      name: "lookup_domain",
                      arguments: '{"domain":"example.org"}',
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        },
      },
      // Streaming tool call
      {
        sse: [
          sseData({
            id: "chunk-t1",
            object: "chat.completion.chunk",
            created: 1_700_000_000,
            model: "deepseek-v4.1-flash",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_port_2",
                      type: "function",
                      function: { name: "scan_port", arguments: '{"port":' },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          }),
          sseData({
            id: "chunk-t2",
            object: "chat.completion.chunk",
            created: 1_700_000_000,
            model: "deepseek-v4.1-flash",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      function: { arguments: "443}" },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          }),
          sseData("[DONE]"),
        ],
      },
    ]);

    const guard = createSsrfGuardingFetch(recording.fetch);
    const router = buildBashoRouter(guard.fetch);

    const tools = [
      {
        name: "lookup_domain",
        description: "Resolve DNS metadata",
        inputSchema: { type: "object", properties: { domain: { type: "string" } }, required: ["domain"] },
      },
      {
        name: "scan_port",
        description: "Inspect a single port",
        inputSchema: { type: "object", properties: { port: { type: "number" } }, required: ["port"] },
      },
    ];

    const completed = await router.complete({
      messages: [{ role: "user", content: "Check example.org" }],
      tools,
      toolChoice: "auto",
    });
    expect(completed.finishReason).toBe("tool_calls");
    expect(completed.toolCalls).toEqual([
      { id: "call_dns_1", name: "lookup_domain", arguments: '{"domain":"example.org"}' },
    ]);

    const events: StreamEvent[] = [];
    for await (const event of router.stream({
      messages: [{ role: "user", content: "Check port 443" }],
      tools,
      toolChoice: { name: "scan_port" },
    })) {
      events.push(event);
    }

    const assembled = events.filter(
      (event): event is Extract<StreamEvent, { type: "tool-call" }> => event.type === "tool-call",
    );
    const finish = events.find(
      (event): event is Extract<StreamEvent, { type: "finish" }> => event.type === "finish",
    );
    expect(assembled).toEqual([
      {
        type: "tool-call",
        toolCall: { id: "call_port_2", name: "scan_port", arguments: '{"port":443}' },
      },
    ]);
    expect(finish?.reason).toBe("tool_calls");
    recording.assertExhausted();
  });

  it("supports local lmstudio() and openaiCompatible() providers without external credentials", async () => {
    const savedOpenAiKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;

    try {
      const recording = createRecordingFetch([
        { json: openAiCompletionJson("local lmstudio ok", "qwen3-14b") },
        { json: openAiCompletionJson("local vllm ok", "llama-4-local") },
      ]);

      const router = createRouter({
        providers: [
          lmstudio({ defaultModel: "qwen3-14b", fetch: recording.fetch }),
          openaiCompatible({
            id: "vllm-local",
            baseURL: "http://127.0.0.1:8000/v1",
            defaultModel: "llama-4-local",
            fetch: recording.fetch,
          }),
        ],
      });

      const status = await router.status();
      expect(status.providers.map((p) => [p.provider, p.configured])).toEqual([
        ["lmstudio", true],
        ["vllm-local", true],
      ]);

      const lmResult = await router.complete({
        provider: "lmstudio",
        messages: [{ role: "user", content: "Offline check 1" }],
      });
      const vllmResult = await router.complete({
        provider: "vllm-local",
        messages: [{ role: "user", content: "Offline check 2" }],
      });

      expect(lmResult.text).toBe("local lmstudio ok");
      expect(vllmResult.text).toBe("local vllm ok");
      expect(recording.requests[0]?.url).toBe("http://127.0.0.1:1234/v1/chat/completions");
      expect(recording.requests[1]?.url).toBe("http://127.0.0.1:8000/v1/chat/completions");
      recording.assertExhausted();
    } finally {
      if (savedOpenAiKey !== undefined) {
        process.env.OPENAI_API_KEY = savedOpenAiKey;
      }
    }
  });

  it("falls back from OpenCode Go 429 to OpenAI and then Anthropic without leaking x-opencode-session", async () => {
    const recording = createRecordingFetch([
      // 1st call: OpenCode Go 429 -> OpenAI succeeds
      { status: 429, headers: { "retry-after": "120" }, json: { error: { type: "rate_limit_error" } } },
      { json: openAiCompletionJson("served by openai", "gpt-6-luna") },
      // 2nd call: OpenCode Go is cooled down; OpenAI 429 -> Anthropic succeeds
      { status: 429, headers: { "retry-after": "120" }, json: { error: { type: "rate_limit_error" } } },
      { json: anthropicCompletionJson("served by anthropic", "claude-haiku-5-5") },
    ]);

    const guard = createSsrfGuardingFetch(recording.fetch);
    const router = buildBashoRouter(guard.fetch);

    const first = await router.complete({
      session: "basho-req-session-99",
      messages: [{ role: "user", content: "Analyze IOC batch 1" }],
    });
    expect(first.route).toEqual({ provider: "openai", model: "gpt-6-luna" });
    expect(first.text).toBe("served by openai");

    const second = await router.complete({
      session: "basho-req-session-100",
      messages: [{ role: "user", content: "Analyze IOC batch 2" }],
    });
    expect(second.route).toEqual({ provider: "anthropic", model: "claude-haiku-5-5" });
    expect(second.text).toBe("served by anthropic");

    expect(recording.requests).toHaveLength(4);
    const [ocgReq, openaiReq1, openaiReq2, anthropicReq] = recording.requests;

    expect(ocgReq?.headers["x-opencode-session"]).toBe("basho-req-session-99");
    expect(ocgReq?.headers["user-agent"]).toBe(BASHO_USER_AGENT);
    expect(ocgReq?.headers.authorization).toBe(`Bearer ${OPENCODE_KEY}`);

    expect(openaiReq1?.headers["x-opencode-session"]).toBeUndefined();
    expect(openaiReq1?.headers["user-agent"]).toBe(BASHO_USER_AGENT);
    expect(openaiReq1?.headers.authorization).toBe(`Bearer ${OPENAI_KEY}`);

    expect(openaiReq2?.headers["x-opencode-session"]).toBeUndefined();
    expect(openaiReq2?.headers.authorization).toBe(`Bearer ${OPENAI_KEY}`);

    expect(anthropicReq?.headers["x-opencode-session"]).toBeUndefined();
    expect(anthropicReq?.headers["user-agent"]).toBe(BASHO_USER_AGENT);
    expect(anthropicReq?.headers["x-api-key"]).toBe(ANTHROPIC_KEY);
    expect(anthropicReq?.headers.authorization).toBeUndefined();

    recording.assertExhausted();
  });
});
