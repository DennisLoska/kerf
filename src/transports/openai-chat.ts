import OpenAI, {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
} from "openai";
import type { ClientOptions } from "openai";
import type {
  ChatCompletion,
  ChatCompletionAssistantMessageParam,
  ChatCompletionChunk,
  ChatCompletionContentPart,
  ChatCompletionContentPartText,
  ChatCompletionCreateParamsBase,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionCreateParamsStreaming,
  ChatCompletionMessageParam,
  ChatCompletionSystemMessageParam,
  ChatCompletionTool,
  ChatCompletionToolChoiceOption,
  ChatCompletionToolMessageParam,
  ChatCompletionUserMessageParam,
} from "openai/resources/chat/completions";
import type { CompletionUsage } from "openai/resources/completions";
import type { Stream } from "openai/core/streaming";

import {
  isNonResponseFormatCapabilityError,
  KerfError,
  markNonResponseFormatCapabilityError,
} from "../errors.js";
import { createToolCallAssembler } from "../streams/assemble-tools.js";
import { createReasoningFilter } from "../streams/reasoning.js";
import type {
  Completion,
  CompletionRequest,
  ContentPart,
  FinishReason,
  Message,
  ModelDefinition,
  ResponseFormat,
  Route,
  StreamEvent,
  ToolCall,
  ToolChoice,
  ToolDefinition,
  Transport,
  TransportRequest,
  Usage,
} from "../types.js";
import { chatCapabilities } from "./capabilities.js";
import { classifyHttpFailure, hasOpenCodeGoMissingSessionIdentifier } from "./http-errors.js";
import type { TransportProviderKind } from "./http-errors.js";
import {
  hasOpenCodeGoMissingSessionEnvelope,
  withOpenCodeGoEnvelopeInspection,
} from "./opencode-go-envelope.js";

export interface OpenAIChatTransportOptions {
  apiKey: string;
  baseURL: string;
  fetch?: typeof globalThis.fetch;
  headers?: HeadersInit;
  models?: readonly ModelDefinition[];
  /** Actual provider kind, enabling exact provider-specific error codes. */
  providerKind?: TransportProviderKind;
}

const TRANSPORT_BLOCKED_HEADERS = new Set(["authorization", "x-api-key", "api-key", "__proto__"]);
const REQUEST_BLOCKED_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "api-key",
  "x-opencode-session",
  "__proto__",
]);

function setSanitizedHeader(
  target: Record<string, string>,
  rawKey: string,
  value: string,
  blocked: ReadonlySet<string>,
): void {
  const key = rawKey.trim().toLowerCase();
  if (key.length === 0 || blocked.has(key)) {
    return;
  }
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function sanitizeHeaders(
  source: HeadersInit | undefined,
  blocked: ReadonlySet<string>,
): Record<string, string> {
  const result: Record<string, string> = {};
  if (source === undefined) {
    return result;
  }

  if (source instanceof Headers) {
    source.forEach((value, key) => {
      setSanitizedHeader(result, key, value, blocked);
    });
    return result;
  }

  if (Array.isArray(source)) {
    for (const [key, value] of source) {
      setSanitizedHeader(result, key, value, blocked);
    }
    return result;
  }

  for (const [key, value] of Object.entries(source)) {
    setSanitizedHeader(result, key, value, blocked);
  }

  return result;
}

function snapshotModel(model: ModelDefinition): ModelDefinition {
  return {
    ...model,
    ...(model.capabilities !== undefined ? { capabilities: { ...model.capabilities } } : {}),
  };
}

function toTextParts(parts: readonly ContentPart[], route: Route): ChatCompletionContentPartText[] {
  const textParts: ChatCompletionContentPartText[] = [];
  for (const part of parts) {
    if (part.type !== "text") {
      throw new KerfError("invalid_request", { route });
    }
    textParts.push({ type: "text", text: part.text });
  }
  return textParts;
}

function toUserContentPart(part: ContentPart, route: Route): ChatCompletionContentPart {
  switch (part.type) {
    case "text":
      return { type: "text", text: part.text };

    case "image": {
      const url =
        part.source.type === "url"
          ? part.source.url
          : `data:${part.mediaType ?? "image/png"};base64,${part.source.data}`;
      return {
        type: "image_url",
        image_url: { url },
      };
    }

    case "file": {
      if (part.source.type === "url") {
        throw markNonResponseFormatCapabilityError(
          new KerfError("unsupported_capability", { route }),
        );
      }
      return {
        type: "file",
        file: {
          file_data: `data:${part.mediaType};base64,${part.source.data}`,
          ...(part.filename !== undefined ? { filename: part.filename } : {}),
        },
      };
    }
  }
}

function toWireMessage(message: Message, route: Route): ChatCompletionMessageParam {
  switch (message.role) {
    case "system": {
      const param: ChatCompletionSystemMessageParam = {
        role: "system",
        content:
          typeof message.content === "string"
            ? message.content
            : toTextParts(message.content, route),
      };
      return param;
    }

    case "user": {
      const param: ChatCompletionUserMessageParam = {
        role: "user",
        content:
          typeof message.content === "string"
            ? message.content
            : message.content.map((part) => toUserContentPart(part, route)),
      };
      return param;
    }

    case "assistant": {
      const param: ChatCompletionAssistantMessageParam = {
        role: "assistant",
      };

      if (typeof message.content === "string") {
        param.content = message.content;
      } else if (message.content !== undefined) {
        param.content = toTextParts(message.content, route);
      } else {
        param.content = null;
      }

      if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
        param.tool_calls = message.toolCalls.map((call) => ({
          id: call.id,
          type: "function" as const,
          function: {
            name: call.name,
            arguments: call.arguments,
          },
        }));
      }

      return param;
    }

    case "tool": {
      const param: ChatCompletionToolMessageParam = {
        role: "tool",
        tool_call_id: message.toolCallId,
        content:
          typeof message.content === "string"
            ? message.content
            : toTextParts(message.content, route),
      };
      return param;
    }
  }
}

function toWireTools(tools: readonly ToolDefinition[]): ChatCompletionTool[] {
  return tools.map((tool) => ({
    type: "function" as const,
    function: {
      name: tool.name,
      ...(tool.description !== undefined ? { description: tool.description } : {}),
      parameters: tool.inputSchema,
      ...(tool.strict !== undefined ? { strict: tool.strict } : {}),
    },
  }));
}

function toWireToolChoice(choice: ToolChoice): ChatCompletionToolChoiceOption {
  if (typeof choice === "string") {
    return choice;
  }
  return {
    type: "function",
    function: { name: choice.name },
  };
}

function toWireResponseFormat(
  format: ResponseFormat,
): ChatCompletionCreateParamsBase["response_format"] {
  switch (format.type) {
    case "text":
      return { type: "text" };
    case "json_object":
      return { type: "json_object" };
    case "json_schema":
      return {
        type: "json_schema",
        json_schema: {
          name: format.name,
          schema: format.schema,
          ...(format.strict !== undefined ? { strict: format.strict } : {}),
        },
      };
  }
}

function normalizeFinishReason(reason: string | null | undefined): FinishReason {
  switch (reason) {
    case "stop":
      return "stop";
    case "length":
      return "length";
    case "tool_calls":
    case "function_call":
      return "tool_calls";
    case "content_filter":
      return "content_filter";
    default:
      return "unknown";
  }
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeUsage(usage: CompletionUsage | null | undefined): Usage | undefined {
  if (usage == null) {
    return undefined;
  }

  const inputTokens = finiteNumber(usage.prompt_tokens);
  const outputTokens = finiteNumber(usage.completion_tokens);
  const totalTokens = finiteNumber(usage.total_tokens);
  const cachedInputTokens = finiteNumber(usage.prompt_tokens_details?.cached_tokens);
  const cacheWriteInputTokens = finiteNumber(usage.prompt_tokens_details?.cache_write_tokens);
  const reasoningTokens = finiteNumber(usage.completion_tokens_details?.reasoning_tokens);

  const normalized: Usage = {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheWriteInputTokens !== undefined ? { cacheWriteInputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };

  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function readReasoningField(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.reasoning_content === "string") {
    return record.reasoning_content;
  }
  if (typeof record.reasoning === "string") {
    return record.reasoning;
  }
  return undefined;
}

function readStringProperty(value: unknown, key: string): string | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const candidate = (value as Record<string, unknown>)[key];
  return typeof candidate === "string" ? candidate : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function extractApiErrorParam(error: APIError): string | undefined {
  return nonEmptyString(error.param) ?? nonEmptyString(readStringProperty(error.error, "param"));
}

function extractApiErrorCode(error: APIError): string | undefined {
  return (
    nonEmptyString(error.code) ??
    nonEmptyString(readStringProperty(error.error, "code")) ??
    nonEmptyString(error.type) ??
    nonEmptyString(readStringProperty(error.error, "type"))
  );
}

const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTDOWN",
  "ESOCKETTIMEDOUT",
  "ERR_SOCKET_CLOSED",
  "ERR_STREAM_PREMATURE_CLOSE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "UND_ERR_DESTROYED",
  "UND_ERR_RESET",
]);

const FETCH_NETWORK_ERROR_MESSAGES = new Set([
  "fetch failed",
  "failed to fetch",
  "load failed",
  "networkerror when attempting to fetch resource.",
  "network request failed",
]);

function isNetworkErrorCode(code: unknown): boolean {
  if (typeof code !== "string") {
    return false;
  }
  const normalized = code.trim().toUpperCase();
  return NETWORK_ERROR_CODES.has(normalized);
}

function isConfirmedNetworkError(error: unknown): boolean {
  const queue: unknown[] = [error];
  const visited = new Set<unknown>();

  while (queue.length > 0 && visited.size < 16) {
    const current = queue.shift();
    if (typeof current !== "object" || current === null || visited.has(current)) {
      continue;
    }
    visited.add(current);

    if (current instanceof APIConnectionError) {
      if (current.cause === undefined) {
        return true;
      }
      queue.push(current.cause);
      continue;
    }

    const record = current as { code?: unknown; cause?: unknown; errors?: unknown };
    if (isNetworkErrorCode(record.code)) {
      return true;
    }

    if (
      current instanceof TypeError &&
      record.code === undefined &&
      record.cause === undefined &&
      FETCH_NETWORK_ERROR_MESSAGES.has(current.message.trim().toLowerCase())
    ) {
      return true;
    }

    if (record.cause !== undefined) {
      queue.push(record.cause);
    }

    if (Array.isArray(record.errors)) {
      for (const nested of record.errors) {
        queue.push(nested);
      }
    }
  }

  return false;
}

function isAbortLikeError(error: unknown): boolean {
  if (error instanceof APIUserAbortError) {
    return true;
  }
  if (error instanceof Error && error.name === "AbortError") {
    return true;
  }
  return false;
}

const OPENCODE_GO_MISSING_SESSION_PAYLOAD = Object.freeze({ type: "MissingSessionID" });

/**
 * Exact Go MissingSessionID payload for an SDK error, else undefined. The SDK
 * keeps only `body.error` (or an `event: error` payload without one), so the
 * kept object's own top level is the original top level or one level deep; it
 * is never searched further. The fetch-boundary mark covers an exact top-level
 * identifier the SDK dropped beside nested details.
 */
function openCodeGoMissingSessionPayload(
  error: APIError,
  providerKind: TransportProviderKind | undefined,
): unknown {
  if (providerKind !== "opencode-go") {
    return undefined;
  }
  return hasOpenCodeGoMissingSessionEnvelope(error.headers) ||
    hasOpenCodeGoMissingSessionIdentifier(error.error)
    ? OPENCODE_GO_MISSING_SESSION_PAYLOAD
    : undefined;
}

function isPromptCacheKeyRejection(
  error: unknown,
  signal: AbortSignal,
  providerKind: TransportProviderKind | undefined,
): boolean {
  if (signal.aborted || !(error instanceof APIError)) {
    return false;
  }
  if (error.status !== 400 && error.status !== 422) {
    return false;
  }
  const param = extractApiErrorParam(error)?.trim().toLowerCase();
  if (param !== "prompt_cache_key") {
    return false;
  }
  // The exact Go diagnostic takes precedence, so it is reported without a retry.
  const classified = classifyHttpFailure({
    status: error.status,
    providerCode: extractApiErrorCode(error),
    parameter: param,
    signal,
    ...(providerKind !== undefined ? { providerKind } : {}),
    errorPayload: openCodeGoMissingSessionPayload(error, providerKind),
  });
  return classified.code === "unsupported_capability";
}

function mapTransportError(
  error: unknown,
  route: Route | undefined,
  signal: AbortSignal,
  providerKind?: TransportProviderKind,
): KerfError {
  if (error instanceof KerfError) {
    if (error.route !== undefined || route === undefined) {
      return error;
    }
    const wrapped = new KerfError(error.code, {
      route,
      ...(error.status !== undefined ? { status: error.status } : {}),
      ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
    });
    return isNonResponseFormatCapabilityError(error)
      ? markNonResponseFormatCapabilityError(wrapped)
      : wrapped;
  }

  if (signal.aborted || isAbortLikeError(error)) {
    return new KerfError("aborted", route !== undefined ? { route } : undefined);
  }

  if (error instanceof APIConnectionTimeoutError) {
    return new KerfError("timeout", route !== undefined ? { route } : undefined);
  }

  if (error instanceof APIConnectionError) {
    if (error.cause instanceof KerfError) {
      return error.cause;
    }
    if (error.cause === undefined || isConfirmedNetworkError(error.cause)) {
      return classifyHttpFailure({ route, networkFailure: true, signal });
    }
    return new KerfError("internal", route !== undefined ? { route } : undefined);
  }

  if (error instanceof APIError) {
    const status = typeof error.status === "number" ? error.status : undefined;
    const providerCode = extractApiErrorCode(error);
    const parameter = extractApiErrorParam(error);
    const retryAfter = error.headers?.get("retry-after") ?? undefined;
    return classifyHttpFailure({
      route,
      status,
      providerCode,
      parameter,
      retryAfter,
      signal,
      ...(providerKind !== undefined ? { providerKind } : {}),
      // Only the exact Go identifier is passed on; status is absent only for
      // in-stream error events.
      errorPayload: openCodeGoMissingSessionPayload(error, providerKind),
      streamEvent: status === undefined,
    });
  }

  if (isConfirmedNetworkError(error)) {
    return classifyHttpFailure({ route, networkFailure: true, signal });
  }

  return new KerfError("internal", route !== undefined ? { route } : undefined);
}

class IsolatedOpenAI extends OpenAI {
  private readonly explicitApiKey: string;

  constructor(options: ClientOptions, apiKey: string) {
    super(options);
    this.explicitApiKey = apiKey;
    // Neutralize any ambient OPENAI_CUSTOM_HEADERS merged into _options.defaultHeaders.
    this._options = {
      ...this._options,
      defaultHeaders: options.defaultHeaders,
    };
  }

  protected override prepareRequest(request: RequestInit): Promise<void> {
    if (request.headers instanceof Headers) {
      request.headers.set("authorization", `Bearer ${this.explicitApiKey}`);
    }
    return Promise.resolve();
  }
}

function createIsolatedOpenAIClient(options: ClientOptions, apiKey: string): OpenAI {
  const env = typeof process !== "undefined" ? process.env : undefined;
  const previousCustomHeaders =
    env !== undefined && Object.hasOwn(env, "OPENAI_CUSTOM_HEADERS")
      ? env.OPENAI_CUSTOM_HEADERS
      : undefined;
  let masked = false;

  if (env !== undefined && previousCustomHeaders !== undefined) {
    try {
      delete env.OPENAI_CUSTOM_HEADERS;
      masked = true;
    } catch {
      // Fall through to IsolatedOpenAI's _options.defaultHeaders reset on restricted env objects.
    }
  }

  try {
    return new IsolatedOpenAI(options, apiKey);
  } finally {
    if (masked && env !== undefined) {
      try {
        env.OPENAI_CUSTOM_HEADERS = previousCustomHeaders;
      } catch {
        // Ignore restore errors on restricted env objects.
      }
    }
  }
}

export class OpenAIChatTransport implements Transport {
  private readonly client: OpenAI;
  private readonly modelsById: ReadonlyMap<string, ModelDefinition>;
  private readonly providerKind: TransportProviderKind | undefined;

  constructor(options: OpenAIChatTransportOptions) {
    this.providerKind = options.providerKind;
    const defaultHeaders = sanitizeHeaders(options.headers, TRANSPORT_BLOCKED_HEADERS);
    this.modelsById = new Map(
      (options.models ?? []).map((model) => [model.id, snapshotModel(model)]),
    );

    this.client = createIsolatedOpenAIClient(
      {
        apiKey: options.apiKey,
        baseURL: options.baseURL,
        ...(options.providerKind === "opencode-go"
          ? { fetch: withOpenCodeGoEnvelopeInspection(options.fetch) }
          : options.fetch !== undefined
            ? { fetch: options.fetch }
            : {}),
        maxRetries: 0,
        dangerouslyAllowBrowser: false,
        organization: null,
        project: null,
        adminAPIKey: null,
        webhookSecret: null,
        logLevel: "off",
        ...(Object.keys(defaultHeaders).length > 0 ? { defaultHeaders } : {}),
      },
      options.apiKey,
    );
  }

  private buildBaseParams(
    route: Route,
    request: Readonly<CompletionRequest>,
    includePromptCacheKey: boolean,
  ): {
    params: Omit<ChatCompletionCreateParamsBase, "stream" | "stream_options">;
    sentPromptCacheKey: boolean;
  } {
    const configured = this.modelsById.get(route.model)?.capabilities;
    const capabilities = chatCapabilities(route.model, configured);

    const params: Omit<ChatCompletionCreateParamsBase, "stream" | "stream_options"> = {
      model: route.model,
      messages: request.messages.map((message) => toWireMessage(message, route)),
    };

    if (request.maxTokens !== undefined) {
      if (capabilities.tokenField === "max_completion_tokens") {
        params.max_completion_tokens = request.maxTokens;
      } else {
        params.max_tokens = request.maxTokens;
      }
    }

    if (request.temperature !== undefined && capabilities.temperature) {
      params.temperature = request.temperature;
    }

    let sentPromptCacheKey = false;
    if (
      includePromptCacheKey &&
      request.promptCacheKey !== undefined &&
      capabilities.promptCacheKey
    ) {
      params.prompt_cache_key = request.promptCacheKey;
      sentPromptCacheKey = true;
    }

    if (request.tools !== undefined && request.tools.length > 0) {
      params.tools = toWireTools(request.tools);
    }

    if (request.toolChoice !== undefined) {
      params.tool_choice = toWireToolChoice(request.toolChoice);
    }

    if (request.responseFormat !== undefined) {
      params.response_format = toWireResponseFormat(request.responseFormat);
    }

    return { params, sentPromptCacheKey };
  }

  private requestOptions(transportRequest: TransportRequest): {
    signal: AbortSignal;
    headers?: Record<string, string>;
  } {
    const sanitized = sanitizeHeaders(transportRequest.headers, REQUEST_BLOCKED_HEADERS);
    return {
      signal: transportRequest.signal,
      ...(Object.keys(sanitized).length > 0 ? { headers: sanitized } : {}),
    };
  }

  private normalizeCompletion(
    response: ChatCompletion,
    route: Route,
    reasoningMode: "preserve" | "strip",
  ): Completion {
    const choice = Array.isArray(response.choices) ? response.choices[0] : undefined;
    if (choice === undefined) {
      throw new KerfError("invalid_output", { route });
    }

    const filter = createReasoningFilter(reasoningMode);
    const textChunks: string[] = [];
    const reasoningChunks: string[] = [];

    const collectEvents = (
      events: ReturnType<typeof filter.pushText>,
    ): void => {
      for (const event of events) {
        if (event.type === "text-delta") {
          textChunks.push(event.text);
        } else if (event.type === "reasoning-delta") {
          reasoningChunks.push(event.text);
        }
      }
    };

    const dedicatedReasoning = readReasoningField(choice.message);
    if (dedicatedReasoning !== undefined && dedicatedReasoning.length > 0) {
      collectEvents(filter.pushReasoning(dedicatedReasoning));
      collectEvents(filter.endReasoning());
    }

    if (typeof choice.message.content === "string" && choice.message.content.length > 0) {
      collectEvents(filter.pushText(choice.message.content));
    }

    collectEvents(filter.finish());

    const toolCalls: ToolCall[] = [];
    for (const call of choice.message.tool_calls ?? []) {
      if (call.type === "function") {
        toolCalls.push({
          id: call.id,
          name: call.function.name,
          arguments: call.function.arguments,
        });
      }
    }

    const reasoning = reasoningChunks.join("");
    const usage = normalizeUsage(response.usage);

    return {
      route: { provider: route.provider, model: route.model },
      text: textChunks.join(""),
      ...(reasoning.length > 0 ? { reasoning } : {}),
      toolCalls,
      finishReason: normalizeFinishReason(choice.finish_reason),
      ...(usage !== undefined ? { usage } : {}),
    };
  }

  async complete(transportRequest: TransportRequest): Promise<Completion> {
    const { route, request, signal } = transportRequest;
    if (signal.aborted) {
      throw new KerfError("aborted", { route });
    }

    const options = this.requestOptions(transportRequest);
    const { params, sentPromptCacheKey } = this.buildBaseParams(route, request, true);
    const nonStreamingParams: ChatCompletionCreateParamsNonStreaming = params;

    try {
      const response = await this.client.chat.completions.create(nonStreamingParams, options);
      return this.normalizeCompletion(response, route, request.reasoning ?? "preserve");
    } catch (error) {
      if (sentPromptCacheKey && isPromptCacheKeyRejection(error, signal, this.providerKind)) {
        const retryBuild = this.buildBaseParams(route, request, false);
        const retryParams: ChatCompletionCreateParamsNonStreaming = retryBuild.params;
        try {
          const retryResponse = await this.client.chat.completions.create(retryParams, options);
          return this.normalizeCompletion(retryResponse, route, request.reasoning ?? "preserve");
        } catch (retryError) {
          throw mapTransportError(retryError, route, signal, this.providerKind);
        }
      }

      throw mapTransportError(error, route, signal, this.providerKind);
    }
  }

  async *stream(transportRequest: TransportRequest): AsyncIterable<StreamEvent> {
    const { route, request, signal } = transportRequest;
    if (signal.aborted) {
      throw new KerfError("aborted", { route });
    }

    const options = this.requestOptions(transportRequest);
    const { params, sentPromptCacheKey } = this.buildBaseParams(route, request, true);
    const streamingParams: ChatCompletionCreateParamsStreaming = {
      ...params,
      stream: true,
      stream_options: { include_usage: true },
    };

    let sdkStream: Stream<ChatCompletionChunk>;
    try {
      sdkStream = await this.client.chat.completions.create(streamingParams, options);
    } catch (error) {
      if (sentPromptCacheKey && isPromptCacheKeyRejection(error, signal, this.providerKind)) {
        const retryBuild = this.buildBaseParams(route, request, false);
        const retryParams: ChatCompletionCreateParamsStreaming = {
          ...retryBuild.params,
          stream: true,
          stream_options: { include_usage: true },
        };
        try {
          sdkStream = await this.client.chat.completions.create(retryParams, options);
        } catch (retryError) {
          throw mapTransportError(retryError, route, signal, this.providerKind);
        }
      } else {
        throw mapTransportError(error, route, signal, this.providerKind);
      }
    }

    const routeCopy: Route = { provider: route.provider, model: route.model };
    const reasoningFilter = createReasoningFilter(request.reasoning ?? "preserve");
    const toolAssembler = createToolCallAssembler();

    let finishReason: FinishReason = "unknown";
    let receivedFinish = false;
    let started = false;
    let usage: Usage | undefined;
    let completed = false;

    try {
      for await (const chunk of sdkStream) {
        if (signal.aborted) {
          throw new KerfError("aborted", { route: routeCopy });
        }

        const chunkUsage = normalizeUsage(chunk.usage);
        if (chunkUsage !== undefined) {
          usage = chunkUsage;
        }

        const choice = chunk.choices[0];
        if (!started) {
          started = true;
          yield { type: "start", route: routeCopy };
        }
        if (choice === undefined) {
          continue;
        }

        const delta = choice.delta;
        const reasoningChunk = readReasoningField(delta);
        if (reasoningChunk !== undefined && reasoningChunk.length > 0) {
          for (const event of reasoningFilter.pushReasoning(reasoningChunk)) {
            yield event;
          }
        }

        if (typeof delta.content === "string" && delta.content.length > 0) {
          for (const event of reasoningFilter.endReasoning()) {
            yield event;
          }
          for (const event of reasoningFilter.pushText(delta.content)) {
            yield event;
          }
        }

        if (delta.tool_calls !== undefined && delta.tool_calls.length > 0) {
          for (const event of reasoningFilter.endReasoning()) {
            yield event;
          }
          for (const toolCall of delta.tool_calls) {
            const deltaEvent: Extract<StreamEvent, { type: "tool-call-delta" }> = {
              type: "tool-call-delta",
              index: toolCall.index,
              ...(toolCall.id !== undefined && toolCall.id.length > 0 ? { id: toolCall.id } : {}),
              ...(toolCall.function?.name !== undefined && toolCall.function.name.length > 0
                ? { name: toolCall.function.name }
                : {}),
              ...(toolCall.function?.arguments !== undefined &&
              toolCall.function.arguments.length > 0
                ? { argumentsDelta: toolCall.function.arguments }
                : {}),
            };
            toolAssembler.push(deltaEvent);
            yield deltaEvent;
          }
        }

        if (choice.finish_reason != null) {
          finishReason = normalizeFinishReason(choice.finish_reason);
          receivedFinish = true;
        }
      }

      if (signal.aborted) {
        throw new KerfError("aborted", { route: routeCopy });
      }

      if (!receivedFinish) {
        throw new KerfError("invalid_output", { route: routeCopy });
      }

      for (const event of reasoningFilter.finish()) {
        yield event;
      }

      const assembledTools = toolAssembler.finish();
      for (const toolCall of assembledTools) {
        yield { type: "tool-call", toolCall };
      }

      completed = true;
      yield {
        type: "finish",
        route: routeCopy,
        reason: finishReason,
        ...(usage !== undefined ? { usage } : {}),
      };
    } catch (error) {
      throw mapTransportError(error, routeCopy, signal, this.providerKind);
    } finally {
      if (!completed && !sdkStream.controller.signal.aborted) {
        sdkStream.controller.abort();
      }
    }
  }

  async listModels(options: { signal: AbortSignal }): Promise<readonly ModelDefinition[]> {
    if (options.signal.aborted) {
      throw new KerfError("aborted");
    }

    try {
      const page = await this.client.models.list({ signal: options.signal });
      const items = Array.isArray(page.data) ? page.data : [];
      const models: ModelDefinition[] = [];
      for (const item of items) {
        if (typeof item.id !== "string" || item.id.length === 0) {
          continue;
        }
        const configured = this.modelsById.get(item.id);
        models.push({
          id: item.id,
          ...(configured?.name !== undefined ? { name: configured.name } : {}),
          protocol: configured?.protocol ?? "openai-chat",
          ...(configured?.capabilities !== undefined
            ? { capabilities: { ...configured.capabilities } }
            : {}),
        });
      }
      return models;
    } catch (error) {
      throw mapTransportError(error, undefined, options.signal, this.providerKind);
    }
  }

  async probe(options: { signal: AbortSignal }): Promise<"ready" | "unreachable" | "unknown"> {
    try {
      await this.client.models.list({ signal: options.signal });
      return "ready";
    } catch {
      return "unreachable";
    }
  }
}
