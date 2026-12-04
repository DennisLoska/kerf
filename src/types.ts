export type ProviderId = string;
export type Protocol = "openai-chat" | "anthropic-messages";

export type ErrorCode =
  | "rate_limited"
  | "provider_unavailable"
  | "timeout"
  | "aborted"
  | "auth"
  | "policy"
  | "invalid_request"
  | "unsupported_capability"
  | "model_not_allowed"
  | "route_unresolved"
  | "invalid_output"
  | "routes_exhausted"
  | "configuration"
  | "internal";

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type JsonSchema = Record<string, unknown>;

export type ModelMatcher = string | RegExp | ((model: string) => boolean);

export interface Route {
  readonly provider: ProviderId;
  readonly model: string;
}

export interface ModelCapabilities {
  jsonSchema?: boolean;
  jsonObject?: boolean;
  tools?: boolean;
  images?: boolean;
  files?: boolean;
  temperature?: boolean;
  promptCacheKey?: boolean;
}

export interface ModelDefinition {
  id: string;
  name?: string;
  protocol?: Protocol;
  capabilities?: ModelCapabilities;
}

export interface CatalogModel extends ModelDefinition {
  provider: ProviderId;
  allowed: boolean;
}

export interface CatalogOptions {
  provider?: ProviderId;
  refresh?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface Catalog {
  models: readonly CatalogModel[];
}

export interface StatusOptions {
  probe?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface Cooldown {
  key: string;
  provider: ProviderId;
  until: number;
  reason: "rate_limited" | "provider_unavailable" | "timeout";
}

export interface CooldownStore {
  get(key: string): Promise<Cooldown | undefined>;
  set(cooldown: Cooldown): Promise<void>;
  list(): Promise<readonly Cooldown[]>;
}

export interface ProviderStatus {
  provider: ProviderId;
  configured: boolean;
  defaultModel: string;
  cooldowns: readonly Cooldown[];
  health: "ready" | "unreachable" | "unknown";
}

export interface RouterStatus {
  providers: readonly ProviderStatus[];
}

export type AttemptFailure =
  | {
      route: Route;
      outcome: "failed";
      code: ErrorCode;
    }
  | {
      route: Route;
      outcome: "skipped";
      reason: "unconfigured" | "cooldown";
    };

export interface FallbackEvent {
  from: Route;
  to: Route;
  reason: ErrorCode | "unconfigured" | "cooldown";
}

export type RouterEvent =
  | { type: "attempt-start"; route: Route; attempt: number }
  | { type: "attempt-failed"; route: Route; code: ErrorCode }
  | { type: "route-skipped"; route: Route; reason: "unconfigured" | "cooldown" }
  | { type: "cooldown-set"; cooldown: Cooldown }
  | { type: "cooldown-store-error"; operation: "get" | "set" | "list" }
  | { type: "fallback"; event: FallbackEvent };

export interface RouterHooks {
  onFallback?(event: FallbackEvent): void;
  onEvent?(event: RouterEvent): void;
}

export interface RoutingPolicy {
  fallbackOn: readonly ErrorCode[];
  cooldownOn: readonly ErrorCode[];
  defaultCooldownMs: number;
  maxCooldownMs: number;
  maxAttempts: number;
  retry: {
    maxRetries: number;
    baseDelayMs: number;
    maxDelayMs: number;
  };
}

export interface SharedProviderConfig {
  id?: ProviderId;
  defaultModel: string;
  allow?: readonly ModelMatcher[];
  headers?: HeadersInit;
  timeoutMs?: number;
  models?: readonly ModelDefinition[];
  fetch?: typeof globalThis.fetch;
  quotaScope?: (route: Route) => string;
}

export interface OpenCodeGoConfig extends SharedProviderConfig {
  kind: "opencode-go";
  apiKey?: string;
  authFile?: string;
  openaiBaseURL?: string;
  anthropicBaseURL?: string;
  session?: string;
  protocols?: Readonly<Record<string, Protocol>>;
  strictProtocols?: boolean;
}

export interface OpenAIConfig extends SharedProviderConfig {
  kind: "openai";
  apiKey?: string;
  baseURL?: string;
}

export interface AnthropicConfig extends SharedProviderConfig {
  kind: "anthropic";
  apiKey?: string;
  baseURL?: string;
  anthropicVersion?: string;
}

export interface CompatibleConfig extends SharedProviderConfig {
  kind: "openai-compatible";
  baseURL: string;
  apiKey?: string;
}

export interface CustomProviderConfig extends SharedProviderConfig {
  kind: "custom";
  id: ProviderId;
  transport: Transport;
}

export type ProviderConfig =
  | OpenCodeGoConfig
  | OpenAIConfig
  | AnthropicConfig
  | CompatibleConfig
  | CustomProviderConfig;

export interface RouterConfig {
  providers: readonly ProviderConfig[];
  fallback?: readonly ProviderId[];
  policy?: Partial<RoutingPolicy>;
  cooldowns?: CooldownStore;
  timeoutMs?: number;
  headers?: HeadersInit;
  hooks?: RouterHooks;
}

export interface RouterBuilder {
  use(provider: ProviderConfig): RouterBuilder;
  fallback(...providers: ProviderId[]): RouterBuilder;
  policy(policy: Partial<RoutingPolicy>): RouterBuilder;
  cooldowns(store: CooldownStore): RouterBuilder;
  timeout(ms: number): RouterBuilder;
  headers(headers: HeadersInit): RouterBuilder;
  hooks(hooks: RouterHooks): RouterBuilder;
  build(): Router;
}

export interface RequestOptions {
  provider?: ProviderId;
  model?: string;
  fallback?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  headers?: HeadersInit;
  session?: string;
  promptCacheKey?: string;
}

export type BinarySource =
  | { type: "base64"; data: string }
  | { type: "url"; url: string };

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image"; source: BinarySource; mediaType?: string }
  | { type: "file"; source: BinarySource; mediaType: string; filename?: string };

export interface ToolDefinition {
  name: string;
  description?: string;
  inputSchema: JsonSchema;
  strict?: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export type Message =
  | { role: "system" | "user"; content: string | readonly ContentPart[] }
  | {
      role: "assistant";
      content?: string | readonly ContentPart[];
      toolCalls?: readonly ToolCall[];
    }
  | {
      role: "tool";
      toolCallId: string;
      content: string | readonly ContentPart[];
      isError?: boolean;
    };

export type ToolChoice = "auto" | "none" | "required" | { name: string };

export type ResponseFormat =
  | { type: "text" }
  | { type: "json_object" }
  | { type: "json_schema"; name: string; schema: JsonSchema; strict?: boolean };

export interface CompletionRequest extends RequestOptions {
  messages: readonly Message[];
  tools?: readonly ToolDefinition[];
  toolChoice?: ToolChoice;
  responseFormat?: ResponseFormat;
  maxTokens?: number;
  temperature?: number;
  reasoning?: "preserve" | "strip";
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  reasoningTokens?: number;
}

export type FinishReason = "stop" | "length" | "tool_calls" | "content_filter" | "unknown";

export interface Completion {
  route: Route;
  text: string;
  reasoning?: string;
  toolCalls: readonly ToolCall[];
  finishReason: FinishReason;
  usage?: Usage;
}

export type StreamEvent =
  | { type: "start"; route: Route }
  | { type: "text-delta"; text: string }
  | { type: "reasoning-delta"; text: string }
  | { type: "reasoning-activity"; active: boolean }
  | {
      type: "tool-call-delta";
      index: number;
      id?: string;
      name?: string;
      argumentsDelta?: string;
    }
  | { type: "tool-call"; toolCall: ToolCall }
  | { type: "finish"; route: Route; reason: FinishReason; usage?: Usage };

export type StructuredMode = "json_schema" | "json_object" | "prompt";

export interface StructuredSchema<T> {
  name: string;
  jsonSchema: JsonSchema;
  validate(value: unknown): T | Promise<T>;
}

export interface StructuredRequest<T>
  extends Omit<CompletionRequest, "responseFormat" | "tools" | "toolChoice"> {
  schema: StructuredSchema<T>;
  modes?: readonly StructuredMode[];
}

export interface StructuredCompletion<T> {
  value: T;
  mode: StructuredMode;
  completion: Completion;
}

export interface Router {
  complete(request: CompletionRequest): Promise<Completion>;
  stream(request: CompletionRequest): AsyncIterable<StreamEvent>;
  completeObject<T>(request: StructuredRequest<T>): Promise<StructuredCompletion<T>>;
  listModels(options?: CatalogOptions): Promise<Catalog>;
  status(options?: StatusOptions): Promise<RouterStatus>;
}

export interface TransportRequest {
  readonly route: Route;
  readonly request: Readonly<CompletionRequest>;
  readonly signal: AbortSignal;
  readonly headers: Readonly<Record<string, string>>;
}

export interface Transport {
  complete(request: TransportRequest): Promise<Completion>;
  stream(request: TransportRequest): AsyncIterable<StreamEvent>;
  listModels?(options: { signal: AbortSignal }): Promise<readonly ModelDefinition[]>;
  probe?(options: { signal: AbortSignal }): Promise<"ready" | "unreachable" | "unknown">;
}
