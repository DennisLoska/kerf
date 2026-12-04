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
  Route,
  StreamEvent,
  ToolCall,
  ToolChoice,
  ToolDefinition,
  Transport,
  TransportRequest,
  Usage,
} from "../types.js";
import { classifyHttpFailure, isOpenCodeGoMissingSession } from "./http-errors.js";
import type { TransportProviderKind } from "./http-errors.js";
import { parseSse } from "./sse.js";

export interface AnthropicMessagesTransportOptions {
  apiKey: string;
  baseURL: string;
  anthropicVersion?: string;
  fetch?: typeof globalThis.fetch;
  headers?: HeadersInit;
  models?: readonly ModelDefinition[];
  /** Actual provider kind, enabling exact provider-specific error codes. */
  providerKind?: TransportProviderKind;
}

const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_MAX_TOKENS = 4_096;

const TRANSPORT_BLOCKED_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "api-key",
  "anthropic-version",
  "__proto__",
]);

const REQUEST_BLOCKED_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "api-key",
  "anthropic-version",
  "x-opencode-session",
  "__proto__",
]);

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

interface AnthropicTextBlock {
  type: "text";
  text: string;
}

interface AnthropicImageBlock {
  type: "image";
  source:
    | { type: "url"; url: string }
    | { type: "base64"; media_type: string; data: string };
}

interface AnthropicDocumentBlock {
  type: "document";
  source:
    | { type: "url"; url: string }
    | { type: "base64"; media_type: "application/pdf"; data: string };
  title?: string;
}

interface AnthropicToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}

type AnthropicUserContentBlock =
  | AnthropicTextBlock
  | AnthropicImageBlock
  | AnthropicDocumentBlock;

interface AnthropicToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  content: string | AnthropicUserContentBlock[];
  is_error?: boolean;
}

type AnthropicMessageContentBlock =
  | AnthropicUserContentBlock
  | AnthropicToolUseBlock
  | AnthropicToolResultBlock;

interface AnthropicWireMessage {
  role: "user" | "assistant";
  content: string | AnthropicMessageContentBlock[];
}

interface AnthropicWireTool {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
}

type AnthropicWireToolChoice =
  | { type: "auto" }
  | { type: "any" }
  | { type: "none" }
  | { type: "tool"; name: string };

interface AnthropicRequestBody {
  model: string;
  max_tokens: number;
  messages: AnthropicWireMessage[];
  system?: string;
  temperature?: number;
  tools?: AnthropicWireTool[];
  tool_choice?: AnthropicWireToolChoice;
  stream?: true;
}

interface RawAnthropicUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
}

interface ToolBlockStreamState {
  receivedJsonDelta: boolean;
  initialInput: unknown;
}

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isNetworkErrorCode(code: unknown): boolean {
  if (typeof code !== "string") {
    return false;
  }
  return NETWORK_ERROR_CODES.has(code.trim().toUpperCase());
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
  if (typeof error !== "object" || error === null) {
    return false;
  }
  return (error as { name?: unknown }).name === "AbortError";
}

function mapTransportError(
  error: unknown,
  route: Route | undefined,
  signal: AbortSignal,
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

  if (isConfirmedNetworkError(error)) {
    return classifyHttpFailure({ route, networkFailure: true, signal });
  }

  return new KerfError("internal", route !== undefined ? { route } : undefined);
}

function classifyAnthropicSseError(
  errorType: string | undefined,
  route: Route,
  payload: unknown,
  providerKind: TransportProviderKind | undefined,
): KerfError {
  if (providerKind === "opencode-go" && isOpenCodeGoMissingSession(payload)) {
    return new KerfError("configuration", { route });
  }
  const normalized = errorType?.trim().toLowerCase();
  switch (normalized) {
    case "rate_limit_error":
      return new KerfError("rate_limited", { route });
    case "overloaded_error":
    case "api_error":
      return new KerfError("provider_unavailable", { route });
    case "timeout_error":
      return new KerfError("timeout", { route });
    case "authentication_error":
    case "permission_error":
      return new KerfError("auth", { route });
    case "content_policy_violation":
    case "policy_violation":
    case "content_filter":
    case "safety_violation":
      return new KerfError("policy", { route });
    case "invalid_request_error":
    case "not_found_error":
    case "request_too_large":
      return new KerfError("invalid_request", { route });
    default:
      return new KerfError("internal", { route });
  }
}

function isRedirectResponse(response: Response): boolean {
  return (
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  );
}

async function rejectIfRedirect(
  response: Response,
  route: Route | undefined,
): Promise<void> {
  if (!isRedirectResponse(response)) {
    return;
  }
  await response.body?.cancel().catch(() => undefined);
  throw new KerfError("invalid_request", {
    ...(route !== undefined ? { route } : {}),
    ...(response.status > 0 ? { status: response.status } : {}),
  });
}

async function readJsonResponse(
  response: Response,
  route: Route | undefined,
  signal: AbortSignal,
): Promise<unknown> {
  let rawText: string;
  try {
    rawText = await response.text();
  } catch (error) {
    if (
      error instanceof KerfError ||
      signal.aborted ||
      isAbortLikeError(error) ||
      isConfirmedNetworkError(error)
    ) {
      throw mapTransportError(error, route, signal);
    }
    throw new KerfError("invalid_output", route !== undefined ? { route } : undefined);
  }

  try {
    return JSON.parse(rawText) as unknown;
  } catch {
    throw new KerfError("invalid_output", route !== undefined ? { route } : undefined);
  }
}

async function classifyResponseFailure(
  response: Response,
  route: Route | undefined,
  signal: AbortSignal,
  providerKind: TransportProviderKind | undefined,
): Promise<KerfError> {
  const retryAfter = response.headers.get("retry-after");
  let providerCode: string | undefined;
  let parameter: string | undefined;
  let errorPayload: unknown;

  try {
    const parsed: unknown = await response.json();
    errorPayload = parsed;
    if (isRecord(parsed)) {
      const nestedError = isRecord(parsed.error) ? parsed.error : undefined;
      providerCode =
        nonEmptyString(nestedError?.code) ??
        nonEmptyString(nestedError?.type) ??
        nonEmptyString(parsed.code) ??
        nonEmptyString(parsed.type);
      parameter = nonEmptyString(nestedError?.param) ?? nonEmptyString(parsed.param);
    }
  } catch {
    // Non-JSON error bodies still classify cleanly by HTTP status.
  }

  return classifyHttpFailure({
    route,
    status: response.status,
    providerCode,
    parameter,
    retryAfter,
    signal,
    ...(providerKind !== undefined ? { providerKind } : {}),
    errorPayload,
  });
}

function toTextOnlyString(parts: readonly ContentPart[], route: Route): string {
  const chunks: string[] = [];
  for (const part of parts) {
    if (part.type !== "text") {
      throw new KerfError("invalid_request", { route });
    }
    chunks.push(part.text);
  }
  return chunks.join("");
}

function toTextBlocks(parts: readonly ContentPart[], route: Route): AnthropicTextBlock[] {
  const blocks: AnthropicTextBlock[] = [];
  for (const part of parts) {
    if (part.type !== "text") {
      throw new KerfError("invalid_request", { route });
    }
    blocks.push({ type: "text", text: part.text });
  }
  return blocks;
}

function toUserContentBlock(part: ContentPart, route: Route): AnthropicUserContentBlock {
  switch (part.type) {
    case "text":
      return { type: "text", text: part.text };

    case "image":
      if (part.source.type === "url") {
        return {
          type: "image",
          source: { type: "url", url: part.source.url },
        };
      }
      return {
        type: "image",
        source: {
          type: "base64",
          media_type: part.mediaType ?? "image/png",
          data: part.source.data,
        },
      };

    case "file": {
      if (part.mediaType.trim().toLowerCase() !== "application/pdf") {
        throw markNonResponseFormatCapabilityError(
          new KerfError("unsupported_capability", { route }),
        );
      }
      if (part.source.type === "url") {
        return {
          type: "document",
          source: { type: "url", url: part.source.url },
          ...(part.filename !== undefined ? { title: part.filename } : {}),
        };
      }
      return {
        type: "document",
        source: {
          type: "base64",
          media_type: "application/pdf",
          data: part.source.data,
        },
        ...(part.filename !== undefined ? { title: part.filename } : {}),
      };
    }
  }
}

function parseToolCallInput(rawArguments: string, route: Route): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArguments) as unknown;
  } catch {
    throw new KerfError("invalid_request", { route });
  }

  if (!isRecord(parsed)) {
    throw new KerfError("invalid_request", { route });
  }

  return parsed;
}

function translateMessages(
  messages: readonly Message[],
  route: Route,
): { system?: string; messages: AnthropicWireMessage[] } {
  const systemParts: string[] = [];
  const wireMessages: AnthropicWireMessage[] = [];
  let pendingToolResults: AnthropicToolResultBlock[] | undefined;

  const flushPendingToolResults = (): void => {
    if (pendingToolResults !== undefined) {
      wireMessages.push({ role: "user", content: pendingToolResults });
      pendingToolResults = undefined;
    }
  };

  for (const message of messages) {
    switch (message.role) {
      case "system": {
        const text =
          typeof message.content === "string"
            ? message.content
            : toTextOnlyString(message.content, route);
        systemParts.push(text);
        break;
      }

      case "tool": {
        const content =
          typeof message.content === "string"
            ? message.content
            : message.content.map((part) => toUserContentBlock(part, route));
        const block: AnthropicToolResultBlock = {
          type: "tool_result",
          tool_use_id: message.toolCallId,
          content,
          ...(message.isError === true ? { is_error: true } : {}),
        };
        if (pendingToolResults === undefined) {
          pendingToolResults = [block];
        } else {
          pendingToolResults.push(block);
        }
        break;
      }

      case "user": {
        flushPendingToolResults();
        const content =
          typeof message.content === "string"
            ? message.content
            : message.content.map((part) => toUserContentBlock(part, route));
        wireMessages.push({ role: "user", content });
        break;
      }

      case "assistant": {
        flushPendingToolResults();
        const blocks: AnthropicMessageContentBlock[] = [];
        if (typeof message.content === "string") {
          if (message.content.length > 0) {
            blocks.push({ type: "text", text: message.content });
          }
        } else if (message.content !== undefined) {
          blocks.push(...toTextBlocks(message.content, route));
        }

        if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
          for (const call of message.toolCalls) {
            blocks.push({
              type: "tool_use",
              id: call.id,
              name: call.name,
              input: parseToolCallInput(call.arguments, route),
            });
          }
        }

        if (blocks.length === 0 && typeof message.content === "string") {
          wireMessages.push({ role: "assistant", content: message.content });
        } else {
          wireMessages.push({ role: "assistant", content: blocks });
        }
        break;
      }
    }
  }

  flushPendingToolResults();

  return {
    ...(systemParts.length > 0 ? { system: systemParts.join("\n\n") } : {}),
    messages: wireMessages,
  };
}

function toWireTools(tools: readonly ToolDefinition[]): AnthropicWireTool[] {
  return tools.map((tool) => ({
    name: tool.name,
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    input_schema: tool.inputSchema,
  }));
}

function toWireToolChoice(choice: ToolChoice): AnthropicWireToolChoice {
  if (typeof choice === "string") {
    switch (choice) {
      case "auto":
        return { type: "auto" };
      case "required":
        return { type: "any" };
      case "none":
        return { type: "none" };
    }
  }
  return { type: "tool", name: choice.name };
}

function normalizeFinishReason(reason: unknown): FinishReason {
  if (typeof reason !== "string") {
    return "unknown";
  }

  switch (reason) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool_calls";
    case "refusal":
      return "content_filter";
    default:
      return "unknown";
  }
}

function mergeRawUsage(target: RawAnthropicUsage, source: unknown): void {
  if (!isRecord(source)) {
    return;
  }

  const inputTokens = finiteNumber(source.input_tokens);
  if (inputTokens !== undefined) {
    target.inputTokens = inputTokens;
  }

  const outputTokens = finiteNumber(source.output_tokens);
  if (outputTokens !== undefined) {
    target.outputTokens = outputTokens;
  }

  const cacheReadInputTokens = finiteNumber(source.cache_read_input_tokens);
  if (cacheReadInputTokens !== undefined) {
    target.cacheReadInputTokens = cacheReadInputTokens;
  }

  const cacheCreationInputTokens = finiteNumber(source.cache_creation_input_tokens);
  if (cacheCreationInputTokens !== undefined) {
    target.cacheCreationInputTokens = cacheCreationInputTokens;
  }
}

function normalizeUsage(raw: RawAnthropicUsage): Usage | undefined {
  const hasInput =
    raw.inputTokens !== undefined ||
    raw.cacheReadInputTokens !== undefined ||
    raw.cacheCreationInputTokens !== undefined;

  const inputTokens = hasInput
    ? (raw.inputTokens ?? 0) +
      (raw.cacheReadInputTokens ?? 0) +
      (raw.cacheCreationInputTokens ?? 0)
    : undefined;
  const outputTokens = raw.outputTokens;
  const totalTokens =
    inputTokens !== undefined && outputTokens !== undefined
      ? inputTokens + outputTokens
      : undefined;

  const usage: Usage = {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(raw.cacheReadInputTokens !== undefined
      ? { cachedInputTokens: raw.cacheReadInputTokens }
      : {}),
    ...(raw.cacheCreationInputTokens !== undefined
      ? { cacheWriteInputTokens: raw.cacheCreationInputTokens }
      : {}),
  };

  return Object.keys(usage).length > 0 ? usage : undefined;
}

export class AnthropicMessagesTransport implements Transport {
  private readonly apiKey: string;
  private readonly baseURL: string;
  private readonly anthropicVersion: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly defaultHeaders: Readonly<Record<string, string>>;
  private readonly modelsById: ReadonlyMap<string, ModelDefinition>;
  private readonly providerKind: TransportProviderKind | undefined;

  constructor(options: AnthropicMessagesTransportOptions) {
    this.apiKey = options.apiKey;
    this.providerKind = options.providerKind;
    this.baseURL = options.baseURL.replace(/\/+$/, "");
    this.anthropicVersion = options.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.defaultHeaders = sanitizeHeaders(options.headers, TRANSPORT_BLOCKED_HEADERS);
    this.modelsById = new Map(
      (options.models ?? []).map((model) => [model.id, snapshotModel(model)]),
    );
  }

  private buildHeaders(
    requestHeaders?: Readonly<Record<string, string>>,
    options: { contentType?: string; accept?: string; route?: Route } = {},
  ): Headers {
    try {
      const headers = new Headers();

      for (const [key, value] of Object.entries(this.defaultHeaders)) {
        headers.set(key, value);
      }

      if (requestHeaders !== undefined) {
        const sanitized = sanitizeHeaders(requestHeaders, REQUEST_BLOCKED_HEADERS);
        for (const [key, value] of Object.entries(sanitized)) {
          headers.set(key, value);
        }
      }

      if (options.contentType !== undefined) {
        headers.set("content-type", options.contentType);
      }
      if (options.accept !== undefined) {
        headers.set("accept", options.accept);
      }

      headers.set("x-api-key", this.apiKey);
      headers.set("anthropic-version", this.anthropicVersion);

      return headers;
    } catch {
      throw new KerfError(
        options.route !== undefined ? "invalid_request" : "configuration",
        options.route !== undefined ? { route: options.route } : undefined,
      );
    }
  }

  private buildRequestBody(
    route: Route,
    request: Readonly<CompletionRequest>,
    stream: boolean,
  ): AnthropicRequestBody {
    if (request.responseFormat !== undefined && request.responseFormat.type !== "text") {
      throw new KerfError("unsupported_capability", { route });
    }

    const translated = translateMessages(request.messages, route);

    const body: AnthropicRequestBody = {
      model: route.model,
      max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
      messages: translated.messages,
      ...(translated.system !== undefined ? { system: translated.system } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.tools !== undefined && request.tools.length > 0
        ? { tools: toWireTools(request.tools) }
        : {}),
      ...(request.toolChoice !== undefined
        ? { tool_choice: toWireToolChoice(request.toolChoice) }
        : {}),
      ...(stream ? { stream: true as const } : {}),
    };

    return body;
  }

  private normalizeCompletion(
    payload: unknown,
    route: Route,
    reasoningMode: "preserve" | "strip",
  ): Completion {
    if (!isRecord(payload) || !Array.isArray(payload.content)) {
      throw new KerfError("invalid_output", { route });
    }

    const filter = createReasoningFilter(reasoningMode);
    const textChunks: string[] = [];
    const reasoningChunks: string[] = [];
    const toolCalls: ToolCall[] = [];

    const collectEvents = (events: ReturnType<typeof filter.pushText>): void => {
      for (const event of events) {
        if (event.type === "text-delta") {
          textChunks.push(event.text);
        } else if (event.type === "reasoning-delta") {
          reasoningChunks.push(event.text);
        }
      }
    };

    for (const block of payload.content) {
      if (!isRecord(block)) {
        continue;
      }

      if (block.type === "thinking") {
        if (typeof block.thinking === "string" && block.thinking.length > 0) {
          collectEvents(filter.pushReasoning(block.thinking));
          collectEvents(filter.endReasoning());
        }
        continue;
      }

      if (block.type === "text") {
        if (typeof block.text === "string" && block.text.length > 0) {
          collectEvents(filter.pushText(block.text));
        }
        continue;
      }

      if (block.type === "tool_use") {
        const id = nonEmptyString(block.id);
        const name = nonEmptyString(block.name);
        if (id === undefined || name === undefined) {
          throw new KerfError("invalid_output", { route });
        }
        toolCalls.push({
          id,
          name,
          arguments: JSON.stringify(block.input ?? {}),
        });
      }
    }

    collectEvents(filter.finish());

    const rawUsage: RawAnthropicUsage = {};
    mergeRawUsage(rawUsage, payload.usage);
    const usage = normalizeUsage(rawUsage);
    const reasoning = reasoningChunks.join("");

    return {
      route: { provider: route.provider, model: route.model },
      text: textChunks.join(""),
      ...(reasoning.length > 0 ? { reasoning } : {}),
      toolCalls,
      finishReason: normalizeFinishReason(payload.stop_reason),
      ...(usage !== undefined ? { usage } : {}),
    };
  }

  async complete(transportRequest: TransportRequest): Promise<Completion> {
    const { route, request, signal, headers: requestHeaders } = transportRequest;
    if (signal.aborted) {
      throw new KerfError("aborted", { route });
    }

    const body = this.buildRequestBody(route, request, false);
    const headers = this.buildHeaders(requestHeaders, {
      contentType: "application/json",
      accept: "application/json",
      route,
    });

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseURL}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        redirect: "manual",
        signal,
      });
    } catch (error) {
      throw mapTransportError(error, route, signal);
    }

    await rejectIfRedirect(response, route);

    if (!response.ok) {
      throw await classifyResponseFailure(response, route, signal, this.providerKind);
    }

    const payload = await readJsonResponse(response, route, signal);

    return this.normalizeCompletion(payload, route, request.reasoning ?? "preserve");
  }

  async *stream(transportRequest: TransportRequest): AsyncIterable<StreamEvent> {
    const { route, request, signal, headers: requestHeaders } = transportRequest;
    if (signal.aborted) {
      throw new KerfError("aborted", { route });
    }

    const body = this.buildRequestBody(route, request, true);
    const headers = this.buildHeaders(requestHeaders, {
      contentType: "application/json",
      accept: "text/event-stream",
      route,
    });

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseURL}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        redirect: "manual",
        signal,
      });
    } catch (error) {
      throw mapTransportError(error, route, signal);
    }

    await rejectIfRedirect(response, route);

    if (!response.ok) {
      throw await classifyResponseFailure(response, route, signal, this.providerKind);
    }

    if (response.body === null) {
      throw new KerfError("invalid_output", { route });
    }

    const responseBody = response.body;
    const routeCopy: Route = { provider: route.provider, model: route.model };
    const reasoningFilter = createReasoningFilter(request.reasoning ?? "preserve");
    const toolAssembler = createToolCallAssembler();
    const activeBlocks = new Set<number>();
    const blockTypes = new Map<number, "text" | "thinking" | "tool_use">();
    const toolBlockStates = new Map<number, ToolBlockStreamState>();
    const rawUsage: RawAnthropicUsage = {};

    let finishReason: FinishReason = "unknown";
    let sawMessageStop = false;
    let started = false;

    function* emit(event: StreamEvent): Generator<StreamEvent> {
      if (!started) {
        started = true;
        yield { type: "start", route: routeCopy };
      }
      yield event;
    }

    try {
      for await (const sseEvent of parseSse(responseBody, signal)) {
        if (signal.aborted) {
          throw new KerfError("aborted", { route: routeCopy });
        }

        let payload: unknown;
        try {
          payload = JSON.parse(sseEvent.data) as unknown;
        } catch {
          throw new KerfError("invalid_output", { route: routeCopy });
        }

        if (!isRecord(payload)) {
          throw new KerfError("invalid_output", { route: routeCopy });
        }

        const eventType =
          typeof payload.type === "string" ? payload.type : sseEvent.event;

        if (eventType === "error" || sseEvent.event === "error") {
          const errorRecord = isRecord(payload.error) ? payload.error : undefined;
          const errorType =
            nonEmptyString(errorRecord?.type) ?? nonEmptyString(errorRecord?.code);
          throw classifyAnthropicSseError(errorType, routeCopy, payload, this.providerKind);
        }

        if (eventType === "ping") {
          continue;
        }

        if (eventType === "message_start") {
          const message = isRecord(payload.message) ? payload.message : undefined;
          if (message !== undefined) {
            mergeRawUsage(rawUsage, message.usage);
            if (message.stop_reason != null) {
              finishReason = normalizeFinishReason(message.stop_reason);
            }
          }
          continue;
        }

        if (eventType === "content_block_start") {
          const index = typeof payload.index === "number" ? payload.index : undefined;
          const block = isRecord(payload.content_block) ? payload.content_block : undefined;
          if (index === undefined || block === undefined) {
            continue;
          }

          activeBlocks.add(index);

          if (block.type === "text") {
            blockTypes.set(index, "text");
            if (typeof block.text === "string" && block.text.length > 0) {
              for (const event of reasoningFilter.endReasoning()) {
                yield* emit(event);
              }
              for (const event of reasoningFilter.pushText(block.text)) {
                yield* emit(event);
              }
            }
          } else if (block.type === "thinking") {
            blockTypes.set(index, "thinking");
            if (typeof block.thinking === "string" && block.thinking.length > 0) {
              for (const event of reasoningFilter.pushReasoning(block.thinking)) {
                yield* emit(event);
              }
            }
          } else if (block.type === "tool_use") {
            const id = nonEmptyString(block.id);
            const name = nonEmptyString(block.name);
            if (id === undefined || name === undefined) {
              throw new KerfError("invalid_output", { route: routeCopy });
            }

            for (const event of reasoningFilter.endReasoning()) {
              yield* emit(event);
            }

            blockTypes.set(index, "tool_use");
            toolBlockStates.set(index, {
              receivedJsonDelta: false,
              initialInput: block.input,
            });

            const deltaEvent: Extract<StreamEvent, { type: "tool-call-delta" }> = {
              type: "tool-call-delta",
              index,
              id,
              name,
            };
            toolAssembler.push(deltaEvent);
            yield* emit(deltaEvent);
          }
          continue;
        }

        if (eventType === "content_block_delta") {
          const index = typeof payload.index === "number" ? payload.index : undefined;
          const delta = isRecord(payload.delta) ? payload.delta : undefined;
          if (index === undefined || delta === undefined) {
            continue;
          }

          if (delta.type === "text_delta") {
            if (typeof delta.text === "string" && delta.text.length > 0) {
              for (const event of reasoningFilter.endReasoning()) {
                yield* emit(event);
              }
              for (const event of reasoningFilter.pushText(delta.text)) {
                yield* emit(event);
              }
            }
          } else if (delta.type === "thinking_delta") {
            if (typeof delta.thinking === "string" && delta.thinking.length > 0) {
              for (const event of reasoningFilter.pushReasoning(delta.thinking)) {
                yield* emit(event);
              }
            }
          } else if (delta.type === "input_json_delta") {
            if (typeof delta.partial_json === "string" && delta.partial_json.length > 0) {
              const toolState = toolBlockStates.get(index);
              if (toolState !== undefined) {
                toolState.receivedJsonDelta = true;
              }
              const deltaEvent: Extract<StreamEvent, { type: "tool-call-delta" }> = {
                type: "tool-call-delta",
                index,
                argumentsDelta: delta.partial_json,
              };
              toolAssembler.push(deltaEvent);
              yield* emit(deltaEvent);
            }
          }
          continue;
        }

        if (eventType === "content_block_stop") {
          const index = typeof payload.index === "number" ? payload.index : undefined;
          if (index === undefined) {
            continue;
          }

          const blockType = blockTypes.get(index);
          if (blockType === "thinking") {
            for (const event of reasoningFilter.endReasoning()) {
              yield* emit(event);
            }
          } else if (blockType === "tool_use") {
            const toolState = toolBlockStates.get(index);
            if (toolState !== undefined && !toolState.receivedJsonDelta) {
              const fallbackArgs = JSON.stringify(toolState.initialInput ?? {});
              const deltaEvent: Extract<StreamEvent, { type: "tool-call-delta" }> = {
                type: "tool-call-delta",
                index,
                argumentsDelta: fallbackArgs,
              };
              toolAssembler.push(deltaEvent);
              yield* emit(deltaEvent);
            }
          }

          activeBlocks.delete(index);
          blockTypes.delete(index);
          toolBlockStates.delete(index);
          continue;
        }

        if (eventType === "message_delta") {
          const delta = isRecord(payload.delta) ? payload.delta : undefined;
          if (delta !== undefined && delta.stop_reason != null) {
            finishReason = normalizeFinishReason(delta.stop_reason);
          }
          mergeRawUsage(rawUsage, payload.usage);
          continue;
        }

        if (eventType === "message_stop") {
          if (activeBlocks.size > 0) {
            throw new KerfError("invalid_output", { route: routeCopy });
          }
          sawMessageStop = true;
          break;
        }
      }

      if (signal.aborted) {
        throw new KerfError("aborted", { route: routeCopy });
      }

      if (!sawMessageStop) {
        throw new KerfError("invalid_output", { route: routeCopy });
      }

      for (const event of reasoningFilter.finish()) {
        yield* emit(event);
      }

      const assembledTools = toolAssembler.finish();
      for (const toolCall of assembledTools) {
        yield* emit({ type: "tool-call", toolCall });
      }

      const usage = normalizeUsage(rawUsage);
      yield* emit({
        type: "finish",
        route: routeCopy,
        reason: finishReason,
        ...(usage !== undefined ? { usage } : {}),
      });
    } catch (error) {
      throw mapTransportError(error, routeCopy, signal);
    }
  }

  async listModels(options: { signal: AbortSignal }): Promise<readonly ModelDefinition[]> {
    if (options.signal.aborted) {
      throw new KerfError("aborted");
    }

    const headers = this.buildHeaders(undefined, { accept: "application/json" });

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseURL}/models`, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: options.signal,
      });
    } catch (error) {
      throw mapTransportError(error, undefined, options.signal);
    }

    await rejectIfRedirect(response, undefined);

    if (!response.ok) {
      throw await classifyResponseFailure(response, undefined, options.signal, this.providerKind);
    }

    const payload = await readJsonResponse(response, undefined, options.signal);

    const items = isRecord(payload) && Array.isArray(payload.data) ? payload.data : [];
    const models: ModelDefinition[] = [];
    for (const item of items) {
      if (!isRecord(item)) {
        continue;
      }
      const id = nonEmptyString(item.id);
      if (id === undefined) {
        continue;
      }

      const configured = this.modelsById.get(id);
      const displayName = nonEmptyString(item.display_name);
      const name = configured?.name ?? displayName;
      models.push({
        id,
        ...(name !== undefined ? { name } : {}),
        protocol: configured?.protocol ?? "anthropic-messages",
        ...(configured?.capabilities !== undefined
          ? { capabilities: { ...configured.capabilities } }
          : {}),
      });
    }

    return models;
  }

  async probe(options: { signal: AbortSignal }): Promise<"ready" | "unreachable" | "unknown"> {
    if (options.signal.aborted) {
      return "unreachable";
    }

    try {
      const headers = this.buildHeaders(undefined, { accept: "application/json" });
      const response = await this.fetchImpl(`${this.baseURL}/models`, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: options.signal,
      });
      await response.body?.cancel().catch(() => undefined);
      return response.ok && !isRedirectResponse(response) ? "ready" : "unreachable";
    } catch {
      return "unreachable";
    }
  }
}
