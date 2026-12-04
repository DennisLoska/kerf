import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
  anthropic,
  createRouter,
  KerfError,
  openai,
  opencodeGo,
} from "../../src/index.js";
import type { StreamEvent, StructuredSchema } from "../../src/index.js";
import { createRecordingFetch, sseData } from "../helpers/fetch.js";

interface StorySummary {
  readonly title: string;
  readonly tags: readonly string[];
}

function openAiCompletionJson(content: string, model: string): unknown {
  return {
    id: "chatcmpl-lothendil",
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
    usage: { prompt_tokens: 18, completion_tokens: 14, total_tokens: 32 },
  };
}

function createStorySchema(asyncValidator = false): StructuredSchema<StorySummary> {
  const validateSync = (value: unknown): StorySummary => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error("Expected object");
    }
    const record = value as Record<string, unknown>;
    if (typeof record.title !== "string" || record.title.trim().length === 0) {
      throw new Error("Expected non-empty title");
    }
    if (!Array.isArray(record.tags) || !record.tags.every((item) => typeof item === "string")) {
      throw new Error("Expected string tags array");
    }
    return { title: record.title, tags: [...record.tags] };
  };

  return {
    name: "story_summary",
    jsonSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["title", "tags"],
      additionalProperties: false,
    },
    validate: asyncValidator
      ? async (value: unknown) => {
          await Promise.resolve();
          return validateSync(value);
        }
      : validateSync,
  };
}

function buildLothendilRouter(fetchImpl: typeof globalThis.fetch) {
  return createRouter({
    providers: [
      opencodeGo({
        apiKey: "ocg-lothendil-key",
        defaultModel: "deepseek-v4.1-flash",
        allow: ["deepseek-v4.1-flash", "deepseek-v4.1-pro"],
        fetch: fetchImpl,
      }),
      openai({
        apiKey: "oai-lothendil-key",
        defaultModel: "gpt-6-luna",
        fetch: fetchImpl,
      }),
      anthropic({
        apiKey: "ant-lothendil-key",
        defaultModel: "claude-haiku-5-5",
        fetch: fetchImpl,
      }),
    ],
  });
}

describe("consumer contract: lothendil", () => {
  it("supports caller-owned sync and async validators without any schema-library dependency", async () => {
    const pkgRaw = await readFile(resolve(process.cwd(), "package.json"), "utf8");
    const pkg = JSON.parse(pkgRaw) as {
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    const runtimeDeps = [
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}),
    ];
    for (const lib of ["zod", "valibot", "arktype", "ajv", "yup", "joi", "superstruct"]) {
      expect(runtimeDeps).not.toContain(lib);
    }

    const recording = createRecordingFetch([
      {
        json: openAiCompletionJson(
          '```json\n{"title":"The Silver Bridge","tags":["lore","river"]}\n```',
          "deepseek-v4.1-flash",
        ),
      },
      {
        json: openAiCompletionJson(
          '{"title":"Mist Over Vale","tags":["chronicle"]}',
          "deepseek-v4.1-flash",
        ),
      },
    ]);

    const router = buildLothendilRouter(recording.fetch);

    const syncResult = await router.completeObject({
      messages: [{ role: "user", content: "Summarize chapter 1" }],
      schema: createStorySchema(false),
    });
    expect(syncResult.value).toEqual({
      title: "The Silver Bridge",
      tags: ["lore", "river"],
    });
    expect(syncResult.mode).toBe("json_schema");
    expect(syncResult.completion.route).toEqual({
      provider: "opencode-go",
      model: "deepseek-v4.1-flash",
    });

    const asyncResult = await router.completeObject({
      messages: [{ role: "user", content: "Summarize chapter 2" }],
      schema: createStorySchema(true),
    });
    expect(asyncResult.value).toEqual({
      title: "Mist Over Vale",
      tags: ["chronicle"],
    });
    expect(asyncResult.mode).toBe("json_schema");
    recording.assertExhausted();
  });

  it("descends json_schema -> json_object -> prompt and memoizes capability per (provider, model)", async () => {
    const recording = createRecordingFetch([
      // 1st call on deepseek-v4.1-flash: json_schema rejected
      {
        status: 400,
        json: {
          error: {
            code: "unsupported_parameter",
            param: "response_format",
            message: "json_schema not supported",
          },
        },
      },
      // 2nd attempt: json_object rejected
      {
        status: 400,
        json: {
          error: {
            code: "unsupported_parameter",
            param: "response_format",
            message: "json_object not supported",
          },
        },
      },
      // 3rd attempt: prompt succeeds
      {
        json: openAiCompletionJson(
          '{"title":"Prompt Fallback","tags":["memo"]}',
          "deepseek-v4.1-flash",
        ),
      },
      // 2nd completeObject on same (opencode-go, deepseek-v4.1-flash): skips straight to prompt!
      {
        json: openAiCompletionJson(
          '{"title":"Memoized Hit","tags":["fast"]}',
          "deepseek-v4.1-flash",
        ),
      },
      // 3rd completeObject on different model (opencode-go, deepseek-v4.1-pro): tries json_schema fresh!
      {
        json: openAiCompletionJson(
          '{"title":"Separate Model Memo","tags":["fresh"]}',
          "deepseek-v4.1-pro",
        ),
      },
    ]);

    const router = buildLothendilRouter(recording.fetch);
    const schema = createStorySchema(false);

    const first = await router.completeObject({
      messages: [{ role: "user", content: "Draft card 1" }],
      schema,
    });
    expect(first.mode).toBe("prompt");
    expect(first.value).toEqual({ title: "Prompt Fallback", tags: ["memo"] });

    const second = await router.completeObject({
      messages: [{ role: "user", content: "Draft card 2" }],
      schema,
    });
    expect(second.mode).toBe("prompt");
    expect(second.value).toEqual({ title: "Memoized Hit", tags: ["fast"] });

    const otherModel = await router.completeObject({
      provider: "opencode-go",
      model: "deepseek-v4.1-pro",
      messages: [{ role: "user", content: "Draft card 3" }],
      schema,
    });
    expect(otherModel.mode).toBe("json_schema");
    expect(otherModel.value).toEqual({ title: "Separate Model Memo", tags: ["fresh"] });

    expect(recording.requests).toHaveLength(5);
    const bodies = recording.requests.map((r) => r.body as Record<string, unknown>);
    expect((bodies[0]?.response_format as Record<string, unknown>)?.type).toBe("json_schema");
    expect((bodies[1]?.response_format as Record<string, unknown>)?.type).toBe("json_object");
    expect(bodies[2]?.response_format).toBeUndefined();
    expect(bodies[3]?.response_format).toBeUndefined();
    expect((bodies[4]?.response_format as Record<string, unknown>)?.type).toBe("json_schema");
    recording.assertExhausted();
  });

  it("fails with invalid_output on bad JSON or validation failure without triggering a second paid generation", async () => {
    const recording = createRecordingFetch([
      // Bad JSON response
      { json: openAiCompletionJson("not json at all", "deepseek-v4.1-flash") },
      // Valid JSON that fails caller validation
      { json: openAiCompletionJson('{"title":"","tags":[123]}', "deepseek-v4.1-flash") },
    ]);

    const router = buildLothendilRouter(recording.fetch);
    const schema = createStorySchema(false);

    await expect(
      router.completeObject({
        messages: [{ role: "user", content: "Return malformed JSON" }],
        schema,
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(KerfError);
      expect((error as KerfError).code).toBe("invalid_output");
      return true;
    });
    expect(recording.requests).toHaveLength(1);

    await expect(
      router.completeObject({
        messages: [{ role: "user", content: "Return schema-invalid JSON" }],
        schema,
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(KerfError);
      expect((error as KerfError).code).toBe("invalid_output");
      return true;
    });
    expect(recording.requests).toHaveLength(2);
    recording.assertExhausted();
  });

  it("streams text deltas cleanly and falls back before first chunk on OpenCode Go 429", async () => {
    const recording = createRecordingFetch([
      { status: 429, headers: { "retry-after": "60" }, json: { error: { type: "rate_limit_error" } } },
      {
        sse: [
          sseData({
            id: "chunk-1",
            object: "chat.completion.chunk",
            created: 1_700_000_000,
            model: "gpt-6-luna",
            choices: [{ index: 0, delta: { role: "assistant", content: "Once " }, finish_reason: null }],
          }),
          sseData({
            id: "chunk-2",
            object: "chat.completion.chunk",
            created: 1_700_000_000,
            model: "gpt-6-luna",
            choices: [{ index: 0, delta: { content: "upon a time." }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
          sseData("[DONE]"),
        ],
      },
    ]);

    const router = buildLothendilRouter(recording.fetch);
    const events: StreamEvent[] = [];
    for await (const event of router.stream({
      messages: [{ role: "user", content: "Begin story." }],
    })) {
      events.push(event);
    }

    expect(events[0]).toEqual({
      type: "start",
      route: { provider: "openai", model: "gpt-6-luna" },
    });
    const text = events
      .filter((e): e is Extract<StreamEvent, { type: "text-delta" }> => e.type === "text-delta")
      .map((e) => e.text)
      .join("");
    expect(text).toBe("Once upon a time.");
    const finish = events.find(
      (e): e is Extract<StreamEvent, { type: "finish" }> => e.type === "finish",
    );
    expect(finish?.usage).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 15 });
    recording.assertExhausted();
  });

  it("lists catalog offline/refreshed and reports offline unknown vs probed health status", async () => {
    const ocgFetch = createRecordingFetch([
      { json: { object: "list", data: [{ id: "deepseek-v4.1-flash" }, { id: "deepseek-v4.1-pro" }] } },
      { json: { object: "list", data: [] } },
    ]);
    const oaiFetch = createRecordingFetch([
      { json: { object: "list", data: [{ id: "gpt-6-luna" }] } },
      { status: 503, text: "service unavailable" },
    ]);
    const antFetch = createRecordingFetch([
      { json: { data: [{ id: "claude-haiku-5-5", display_name: "Claude Haiku 5.5" }] } },
      { json: { data: [] } },
    ]);

    const router = createRouter({
      providers: [
        opencodeGo({
          apiKey: "ocg-lothendil-key",
          defaultModel: "deepseek-v4.1-flash",
          allow: ["deepseek-v4.1-flash", "deepseek-v4.1-pro"],
          fetch: ocgFetch.fetch,
        }),
        openai({
          apiKey: "oai-lothendil-key",
          defaultModel: "gpt-6-luna",
          fetch: oaiFetch.fetch,
        }),
        anthropic({
          apiKey: "ant-lothendil-key",
          defaultModel: "claude-haiku-5-5",
          fetch: antFetch.fetch,
        }),
      ],
    });

    // Offline catalog and status make zero HTTP requests.
    const offlineCatalog = await router.listModels();
    expect(offlineCatalog.models.map((m) => `${m.provider}:${m.id}:${m.allowed}`)).toEqual([
      "opencode-go:deepseek-v4.1-flash:true",
      "openai:gpt-6-luna:true",
      "anthropic:claude-haiku-5-5:true",
    ]);

    const offlineStatus = await router.status();
    expect(offlineStatus.providers.map((p) => [p.provider, p.configured, p.health])).toEqual([
      ["opencode-go", true, "unknown"],
      ["openai", true, "unknown"],
      ["anthropic", true, "unknown"],
    ]);
    expect(ocgFetch.requests).toHaveLength(0);
    expect(oaiFetch.requests).toHaveLength(0);
    expect(antFetch.requests).toHaveLength(0);

    // Refreshed catalog & probed status hit synthetic HTTP.
    const refreshedCatalog = await router.listModels({ refresh: true });
    expect(refreshedCatalog.models.map((m) => `${m.provider}:${m.id}`)).toEqual(
      expect.arrayContaining([
        "opencode-go:deepseek-v4.1-flash",
        "opencode-go:deepseek-v4.1-pro",
        "openai:gpt-6-luna",
        "anthropic:claude-haiku-5-5",
      ]),
    );

    const probedStatus = await router.status({ probe: true });
    expect(probedStatus.providers.map((p) => [p.provider, p.health])).toEqual([
      ["opencode-go", "ready"],
      ["openai", "unreachable"],
      ["anthropic", "ready"],
    ]);
    ocgFetch.assertExhausted();
    oaiFetch.assertExhausted();
    antFetch.assertExhausted();
  });
});
