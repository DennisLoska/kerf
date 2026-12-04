import { describe, expect, expectTypeOf, it } from "vitest";

import * as typesModule from "../src/types.js";
import type {
  BinarySource,
  Completion,
  CompletionRequest,
  ContentPart,
  FinishReason,
  JsonSchema,
  Message,
  Protocol,
  ProviderConfig,
  ResponseFormat,
  Route,
  Router,
  StreamEvent,
  StructuredCompletion,
  StructuredMode,
  StructuredSchema,
  ToolCall,
  Transport,
  TransportRequest,
  Usage,
} from "../src/types.js";

async function* emptyStream(): AsyncGenerator<StreamEvent> {
  yield* [] as StreamEvent[];
}

describe("types module", () => {
  it("is importable at runtime with no import-time side effects", () => {
    expect(typeof typesModule).toBe("object");
  });
});

describe("ProviderConfig", () => {
  it("is a discriminated union over kind", () => {
    expectTypeOf<ProviderConfig["kind"]>().toEqualTypeOf<
      "opencode-go" | "openai" | "anthropic" | "openai-compatible" | "custom"
    >();
    expectTypeOf<ProviderConfig["defaultModel"]>().toEqualTypeOf<string>();

    type OpenCodeGo = Extract<ProviderConfig, { kind: "opencode-go" }>;
    expectTypeOf<OpenCodeGo["protocols"]>().toEqualTypeOf<
      Readonly<Record<string, Protocol>> | undefined
    >();

    type OpenAI = Extract<ProviderConfig, { kind: "openai" }>;
    expectTypeOf<OpenAI["baseURL"]>().toEqualTypeOf<string | undefined>();

    type Anthropic = Extract<ProviderConfig, { kind: "anthropic" }>;
    expectTypeOf<Anthropic["anthropicVersion"]>().toEqualTypeOf<string | undefined>();

    type Compatible = Extract<ProviderConfig, { kind: "openai-compatible" }>;
    expectTypeOf<Compatible["baseURL"]>().toEqualTypeOf<string>();

    type Custom = Extract<ProviderConfig, { kind: "custom" }>;
    expectTypeOf<Custom["id"]>().toEqualTypeOf<string>();
    expectTypeOf<Custom["transport"]>().toEqualTypeOf<Transport>();
  });

  it("only admits the documented protocol identifiers", () => {
    expectTypeOf<Protocol>().toEqualTypeOf<"openai-chat" | "anthropic-messages">();
  });
});

describe("Message", () => {
  it("discriminates by role", () => {
    expectTypeOf<Message["role"]>().toEqualTypeOf<"system" | "user" | "assistant" | "tool">();

    type SystemOrUser = Extract<Message, { role: "system" | "user" }>;
    expectTypeOf<SystemOrUser["content"]>().toEqualTypeOf<string | readonly ContentPart[]>();

    type Assistant = Extract<Message, { role: "assistant" }>;
    expectTypeOf<Assistant["content"]>().toEqualTypeOf<
      string | readonly ContentPart[] | undefined
    >();
    expectTypeOf<Assistant["toolCalls"]>().toEqualTypeOf<readonly ToolCall[] | undefined>();

    type ToolMessage = Extract<Message, { role: "tool" }>;
    expectTypeOf<ToolMessage["toolCallId"]>().toEqualTypeOf<string>();
    expectTypeOf<ToolMessage["content"]>().toEqualTypeOf<string | readonly ContentPart[]>();
    expectTypeOf<ToolMessage["isError"]>().toEqualTypeOf<boolean | undefined>();
  });
});

describe("ContentPart", () => {
  it("discriminates by part type", () => {
    expectTypeOf<ContentPart["type"]>().toEqualTypeOf<"text" | "image" | "file">();

    type TextPart = Extract<ContentPart, { type: "text" }>;
    expectTypeOf<TextPart["text"]>().toEqualTypeOf<string>();

    type ImagePart = Extract<ContentPart, { type: "image" }>;
    expectTypeOf<ImagePart["source"]>().toEqualTypeOf<BinarySource>();

    type FilePart = Extract<ContentPart, { type: "file" }>;
    expectTypeOf<FilePart["mediaType"]>().toEqualTypeOf<string>();
    expectTypeOf<FilePart["filename"]>().toEqualTypeOf<string | undefined>();
  });
});

describe("ResponseFormat", () => {
  it("discriminates by format type", () => {
    expectTypeOf<ResponseFormat["type"]>().toEqualTypeOf<"text" | "json_object" | "json_schema">();

    type JsonSchemaFormat = Extract<ResponseFormat, { type: "json_schema" }>;
    expectTypeOf<JsonSchemaFormat["name"]>().toEqualTypeOf<string>();
    expectTypeOf<JsonSchemaFormat["schema"]>().toEqualTypeOf<JsonSchema>();
    expectTypeOf<JsonSchemaFormat["strict"]>().toEqualTypeOf<boolean | undefined>();
  });
});

describe("StreamEvent", () => {
  it("discriminates by event type", () => {
    expectTypeOf<StreamEvent["type"]>().toEqualTypeOf<
      | "start"
      | "text-delta"
      | "reasoning-delta"
      | "reasoning-activity"
      | "tool-call-delta"
      | "tool-call"
      | "finish"
    >();

    type Start = Extract<StreamEvent, { type: "start" }>;
    expectTypeOf<Start["route"]>().toEqualTypeOf<Route>();

    type TextDelta = Extract<StreamEvent, { type: "text-delta" }>;
    expectTypeOf<TextDelta["text"]>().toEqualTypeOf<string>();

    type ToolCallDelta = Extract<StreamEvent, { type: "tool-call-delta" }>;
    expectTypeOf<ToolCallDelta["index"]>().toEqualTypeOf<number>();

    type Finish = Extract<StreamEvent, { type: "finish" }>;
    expectTypeOf<Finish["reason"]>().toEqualTypeOf<FinishReason>();
    expectTypeOf<Finish["usage"]>().toEqualTypeOf<Usage | undefined>();
  });
});

describe("Transport", () => {
  it("is Kerf-owned and only requires complete and stream", () => {
    expectTypeOf<Transport["complete"]>().parameter(0).toEqualTypeOf<TransportRequest>();
    expectTypeOf<Transport["complete"]>().returns.toEqualTypeOf<Promise<Completion>>();
    expectTypeOf<Transport["stream"]>().parameter(0).toEqualTypeOf<TransportRequest>();
    expectTypeOf<Transport["stream"]>().returns.toEqualTypeOf<AsyncIterable<StreamEvent>>();

    expectTypeOf<TransportRequest["request"]>().toEqualTypeOf<Readonly<CompletionRequest>>();
    expectTypeOf<TransportRequest["headers"]>().toEqualTypeOf<Readonly<Record<string, string>>>();
    expectTypeOf<TransportRequest["route"]>().toEqualTypeOf<Route>();
    expectTypeOf<TransportRequest["signal"]>().toEqualTypeOf<AbortSignal>();

    const minimal: Transport = {
      complete: async () => ({
        route: { provider: "custom", model: "model-1" },
        text: "",
        toolCalls: [],
        finishReason: "stop",
      }),
      stream: () => emptyStream(),
    };

    expect(minimal.listModels).toBeUndefined();
    expect(minimal.probe).toBeUndefined();
  });
});

describe("StructuredSchema", () => {
  it("validates unknown input and may resolve asynchronously", () => {
    type Widget = { id: string };

    expectTypeOf<StructuredSchema<Widget>["validate"]>().parameter(0).toEqualTypeOf<unknown>();
    expectTypeOf<StructuredSchema<Widget>["validate"]>().returns.toEqualTypeOf<
      Widget | Promise<Widget>
    >();

    const syncSchema: StructuredSchema<Widget> = {
      name: "widget",
      jsonSchema: { type: "object" },
      validate: (value) => ({ id: String(value) }),
    };
    const asyncSchema: StructuredSchema<Widget> = {
      name: "widget",
      jsonSchema: { type: "object" },
      validate: async (value) => ({ id: String(value) }),
    };

    expect(syncSchema.validate("a")).toEqual({ id: "a" });
    expect(asyncSchema.validate("b")).toBeInstanceOf(Promise);
  });
});

describe("Router", () => {
  it("preserves the caller's validated type through completeObject", () => {
    expectTypeOf(routerTypeProbe).toBeFunction();
  });
});

function routerTypeProbe(router: Router, schema: StructuredSchema<{ id: string }>): void {
  const result = router.completeObject({
    messages: [{ role: "user", content: "hello" }],
    schema,
  });

  expectTypeOf(result).toEqualTypeOf<Promise<StructuredCompletion<{ id: string }>>>();
  expectTypeOf<StructuredCompletion<{ id: string }>["mode"]>().toEqualTypeOf<StructuredMode>();
  expectTypeOf<StructuredCompletion<{ id: string }>["value"]>().toEqualTypeOf<{ id: string }>();
}
