# Kerf — Open-Source Multi-Provider TypeScript LLM Router SDK

**Status:** Approved (`auto-approve: true` — `"Oneshot Harness. I approved the designs and implementation plan and make sure that everything works."`)  
**Date:** 2026-12-04  
**License:** MIT  
**Package:** `kerf` (unscoped npm package, confirmed available)  
**Repository:** `DennisLoska/kerf`

> One sharp interface for the models you use. Compose providers, declare your preferences, and let Kerf handle the routing.

Kerf feels like a thoughtfully composed Neovim configuration: explicit defaults, small composable primitives, escape hatches where necessary, and zero external infrastructure required to get started.

---

## 1. Architecture Approaches (auto-approved)

### Approach A — Composed Router with Protocol Adapters *(Chosen)*

```text
                ┌───────────────────────┐
                │  Builder / Config     │
                └───────────┬───────────┘
                            ▼
                ┌───────────────────────┐
                │        Router         │
                │ Policy · Model · Retry│
                └───────┬─────────┬─────┘
                        │         │
                        │         ▼
                        │   CooldownStore
                        ▼
                ┌───────────────────────┐
                │       Transport       │
                └───────┬─────────┬─────┘
                        │         │
                        ▼         ▼
                 OpenAI Chat    Anthropic
                     │           Messages
                     ▼              ▼
                 openai SDK    Native HTTP
```

The Router owns selection, allowlist enforcement, time budgets, cooldowns, and failover. Protocol adapters own wire translation. Provider factories supply protocol configuration, credential resolution, and provider-specific capabilities.

**Why chosen:**
- OpenCode Go can serve both `openai-chat` and `anthropic-messages` protocols without duplicating provider logic.
- Tests substitute deterministic `Transport` fakes without mocking third-party SDK internals.
- Consumers (`basho`, `lothendil`, `telos`) get one deep, stable interface covering streaming, tools, multimodal input, structured output, usage accounting, catalogs, and health status.
- Routing policy stays completely insulated from wire formats.

### Approach B — Thin Wrappers Around Each Vendor SDK *(Rejected)*

Expose vendor SDK clients behind a thin routing wrapper. Rejected because vendor SDK types and retry semantics leak into consumers, and unifying OpenCode Go's dual protocol + portable structured output + streamed tool assembly becomes fragmented.

### Approach C — Wrap an Existing Generic AI Framework *(Rejected)*

Layer cooldown/fallback policy on top of a large external AI SDK. Rejected due to heavy dependency surface, external API conventions fighting Kerf's composable builder ergonomics, and limited control over OpenCode Go auth, custom `fetch` SSRF guards, and header isolation.

---

## 2. Public Interface Design (auto-approved)

### 2.1 Fluent Builder & Declarative Config Equivalence

Both styles construct the exact same `RouterConfig`:

```ts
import {
  kerf,
  opencodeGo,
  openai,
  anthropic,
  fileCooldownStore,
} from "kerf";

// Fluent builder
const ai = kerf()
  .use(opencodeGo({
    defaultModel: "deepseek-v4.1-flash",
    allow: ["deepseek-*", "glm-*"],
  }))
  .use(openai({
    defaultModel: "gpt-6-luna",
    allow: ["gpt-6-luna", "gpt-6.2-sol"],
  }))
  .use(anthropic({
    defaultModel: "claude-haiku-5-5",
    allow: ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"],
  }))
  .fallback("opencode-go", "openai", "anthropic")
  .cooldowns(fileCooldownStore())
  .timeout(30_000)
  .build();

// Equivalent declarative config (or createRouter(config))
const ai2 = kerf({
  providers: [
    { kind: "opencode-go", defaultModel: "deepseek-v4.1-flash", allow: ["deepseek-*", "glm-*"] },
    { kind: "openai", defaultModel: "gpt-6-luna", allow: ["gpt-6-luna", "gpt-6.2-sol"] },
    { kind: "anthropic", defaultModel: "claude-haiku-5-5", allow: ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"] },
  ],
  fallback: ["opencode-go", "openai", "anthropic"],
  cooldowns: fileCooldownStore(),
  timeoutMs: 30_000,
});
```

### 2.2 Configuration Types & Factories

```ts
export function kerf(): RouterBuilder;
export function kerf(config: RouterConfig): Router;
export function createRouter(config: RouterConfig): Router;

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

export type ProviderId = string;
export type Protocol = "openai-chat" | "anthropic-messages";

export interface RouterConfig {
  providers: readonly ProviderConfig[];
  fallback?: readonly ProviderId[];
  policy?: Partial<RoutingPolicy>;
  cooldowns?: CooldownStore;
  timeoutMs?: number;
  headers?: HeadersInit;
  hooks?: RouterHooks;
}

export type ModelMatcher = string | RegExp | ((model: string) => boolean);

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

export type ProviderConfig =
  | OpenCodeGoConfig
  | OpenAIConfig
  | AnthropicConfig
  | CompatibleConfig
  | CustomProviderConfig;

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

export function opencodeGo(config: Omit<OpenCodeGoConfig, "kind">): OpenCodeGoConfig;
export function openai(config: Omit<OpenAIConfig, "kind">): OpenAIConfig;
export function anthropic(config: Omit<AnthropicConfig, "kind">): AnthropicConfig;
export function openaiCompatible(config: Omit<CompatibleConfig, "kind">): CompatibleConfig;
export function lmstudio(config: Omit<CompatibleConfig, "kind" | "baseURL"> & { baseURL?: string }): CompatibleConfig;
export function custom(config: Omit<CustomProviderConfig, "kind">): CustomProviderConfig;
```

**Construction invariants:**
- Default provider IDs: `"opencode-go"`, `"openai"`, `"anthropic"`, `"lmstudio"` (via `lmstudio()`), `"openai-compatible"` (unless `id` is overridden).
- Duplicate provider IDs, empty provider list, unknown fallback IDs, non-positive timeouts, or a `defaultModel` disallowed by its own `allow` list throw `KerfError("configuration")` immediately during `build()`/`createRouter()`.
- Without `.fallback()`, provider registration order is the ladder.
- Missing `allow` permits all models; empty `allow: []` permits none. String matchers support exact IDs and anchored `*` wildcards (e.g. `"gpt-6*"`, `"claude-*"`).
- `build()` snapshots configuration so later builder mutations do not affect previously built routers.
- Construction performs zero network calls or credential probes.

### 2.3 Routing, Selection & Failover Policy

```ts
export interface Route {
  readonly provider: ProviderId;
  readonly model: string;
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
```

**Default policy:**
- `fallbackOn`: `["rate_limited", "provider_unavailable", "timeout"]`
- `cooldownOn`: `["rate_limited", "provider_unavailable"]`
- `defaultCooldownMs`: `60_000` (1 min)
- `maxCooldownMs`: `86_400_000` (24h)
- `maxAttempts`: `8`
- `retry`: `{ maxRetries: 0, baseDelayMs: 250, maxDelayMs: 2_000 }`

**Selection rules:**
1. **No override:** Walk the configured ladder using each provider's `defaultModel`. Unconfigured providers (e.g. missing API key) and providers with an active cooldown are skipped (emitting `route-skipped` and `onFallback` when moving past a cooling-down/skipped primary).
2. **Explicit `provider` only:** Uses that provider's `defaultModel`. Pinned (`fallback` defaults to `false`).
3. **Explicit `provider` + `model`:** Uses that exact route. Pinned (`fallback` defaults to `false`). Supports `"provider/model"` prefix normalization only when explicitly matching `provider/` or via explicit `provider` + `model`.
4. **Explicit `model` only:** Finds providers in ladder order whose configured `models` catalog or `defaultModel` or explicit `allow` (when unambiguous) matches the model. If zero match or multiple match ambiguously, throws `KerfError("route_unresolved")`.
5. **Explicit override + `fallback: true`:** Tries the requested route first, then continues down the remaining ladder using each fallback provider's `defaultModel`.
6. **Allowlist enforcement:** Always validated BEFORE any network call. A disallowed model throws `ModelNotAllowedError` immediately and NEVER falls back to another paid route.
7. **Unconfigured providers:** During ladder traversal, providers without credentials are skipped with `route-skipped` (`reason: "unconfigured"`). If a pinned provider has no credentials, throws `KerfError("auth")`. If every candidate is unconfigured/cooling down, throws `RoutesExhaustedError`.

### 2.4 Messages, Tools, Streaming, Structured Output, Catalog & Status

```ts
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonSchema = Record<string, unknown>;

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
  | { role: "assistant"; content?: string | readonly ContentPart[]; toolCalls?: readonly ToolCall[] }
  | { role: "tool"; toolCallId: string; content: string | readonly ContentPart[]; isError?: boolean };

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
  | { type: "tool-call-delta"; index: number; id?: string; name?: string; argumentsDelta?: string }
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
```

**Streaming guarantees:**
- Emits `start` with the committed route, then deltas / `tool-call` events, then exactly one `finish` event.
- Pre-output failover: if the route fails with a fallback-eligible error BEFORE any caller-visible event (`start`, `text-delta`, `reasoning-delta`, `tool-call-delta`, `tool-call`) is yielded, the router seamlessly falls back to the next route.
- Post-output termination: once any caller-visible event has been emitted, errors terminate the stream immediately — never splice two providers' responses together.
- `reasoning: "strip"` strips `<think>...</think>` blocks across arbitrary chunk boundaries and keeps dedicated reasoning fields out of visible `text` / `text-delta`, while still emitting `reasoning-activity` events.
- Breaking out of `for await` aborts the underlying transport request cleanly.

**Structured output guarantees:**
- Default capability ladder: `json_schema` → `json_object` → `prompt`.
- Only explicit `unsupported_capability` errors descend the ladder (memoized per `provider:model`). Arbitrary HTTP 400 errors fail fast without descending or falling back to paid providers.
- JSON extraction handles raw JSON and markdown ` ```json ` fenced blocks without `eval`.
- Parse/validation failures throw `KerfError("invalid_output")` (never silently trigger paid retries).

---

## 3. Deep Module Boundaries & Seams (auto-approved)

### 3.1 `Transport` Seam

```ts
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
```

- Transports execute one single route; they never perform cross-provider fallback or mutate cooldowns.
- Built-in transports:
  - `OpenAIChatTransport` (backed by `openai` npm SDK with `maxRetries: 0`, custom `fetch`, `max_completion_tokens` & temperature capability rules for `gpt-6*`/`o1`/`o3`/`o4`, `prompt_cache_key` with capability fallback, streamed tool-call delta assembly).
  - `AnthropicMessagesTransport` (native `fetch` to `/v1/messages` with `x-api-key`, `anthropic-version`, native tool_use/tool_result blocks, image + PDF document blocks, SSE parser across arbitrary chunk boundaries, thinking/usage/cache-token normalization).

### 3.2 `CooldownStore` Seam

```ts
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

export function memoryCooldownStore(): CooldownStore;
export function fileCooldownStore(options?: { path?: string; lockTimeoutMs?: number }): CooldownStore;
```

- `set()` enforces monotonic expiry (`Math.max(existing.until, incoming.until)`).
- `fileCooldownStore()` defaults to `${XDG_CACHE_HOME:-~/.cache}/kerf/cooldowns.json`, uses an adjacent exclusive lock file (`open(..., "wx")`) with PID/ownership metadata and bounded timeout, writes to a unique sibling temp file with mode `0o600`, atomically renames over target, and prunes expired entries.
- If the file store fails on disk I/O, the Router emits `{ type: "cooldown-store-error" }` and keeps process-local fallback protection so exhausted routes are not retried in a tight loop.

---

## 4. Provider Behavior & Security (auto-approved)

| Provider | Wire Protocol | Credential Precedence | Default Endpoint |
| :--- | :--- | :--- | :--- |
| `opencode-go` | `openai-chat` or `anthropic-messages` | `config.apiKey` → `process.env.OPENCODE_API_KEY` → `~/.local/share/opencode/auth.json` (`["opencode-go"].key`) | `https://opencode.ai/inference/go/openai/v1` / `https://opencode.ai/inference/go/anthropic/v1` |
| `openai` | `openai-chat` | `config.apiKey` → `process.env.OPENAI_API_KEY` | `https://api.openai.com/v1` |
| `anthropic` | `anthropic-messages` | `config.apiKey` → `process.env.ANTHROPIC_API_KEY` | `https://api.anthropic.com/v1` |
| `lmstudio` | `openai-chat` | Optional `config.apiKey` (defaults to `"local"` placeholder) | `http://127.0.0.1:1234/v1` |
| `openai-compatible` | `openai-chat` | Optional `config.apiKey` | Required `config.baseURL` |
| `custom` | Caller-owned | Caller-owned | Caller-owned |

**OpenCode Go protocol resolution:**
1. Explicit `config.protocols[bareModelId]` (or full `modelId`)
2. Matching `config.models` entry's `protocol`
3. Built-in rule: `claude-*` or `*/claude-*` → `"anthropic-messages"`; all others → `"openai-chat"` (unless `strictProtocols: true`, in which case unmapped models throw `KerfError("configuration")`).
- NEVER routes to `/zen/v1/`.
- `session` (`x-opencode-session`) is scoped strictly to `opencode-go` and NEVER forwarded to fallback providers.

**Security invariants:**
1. Auth headers (`Authorization`, `x-api-key`, `x-opencode-session`) are strictly isolated per provider and never carried across fallback attempts or overrideable by untrusted request headers.
2. Errors and hooks never contain raw API keys, auth headers, credential-bearing URLs, or unsanitized raw SDK error dumps. `KerfError.toJSON()` outputs only allowlisted sanitized fields.
3. Custom `fetch` is honored for ALL provider HTTP operations (completions, streaming, model listing, probing) so consumer SSRF guards (e.g. `basho`) are never bypassed.
4. No import-time filesystem reads, env reads, or network calls.
5. Portable standard Node built-ins (`node:fs/promises`, `node:os`, `node:path`, `node:crypto`) — zero `Bun.*` runtime coupling, works identically in Node >= 22.13 and Bun.

---

## 5. Errors & Observability (auto-approved)

- `ErrorCode`: `"rate_limited" | "provider_unavailable" | "timeout" | "aborted" | "auth" | "policy" | "invalid_request" | "unsupported_capability" | "model_not_allowed" | "route_unresolved" | "invalid_output" | "routes_exhausted" | "configuration" | "internal"`
- `KerfError`, `ModelNotAllowedError`, `RoutesExhaustedError` (with `attempts: readonly AttemptFailure[]`).
- `Retry-After` supports both integer delta-seconds and HTTP-date formats, clamped to `maxCooldownMs`.
- `RouterHooks`: `onFallback(event)` and `onEvent(event)` — exceptions in hooks are swallowed and never affect routing or generation.

---

## 6. Modules, Packaging, Testing & CI (auto-approved)

- **Runtime dependency:** `openai` only. Zero `zod` runtime or peer dependency.
- **Build:** `tsc -p tsconfig.build.json` emitting ESM `.js`, `.d.ts`, `.d.ts.map`, `.js.map` under `dist/`.
- **Package exports:** `"."` → `{ types: "./dist/index.d.ts", import: "./dist/index.js" }`, `"files": ["dist", "README.md", "LICENSE"]`, `"publishConfig": { "access": "public" }`, `"sideEffects": false`.
- **Testing:** Vitest (runs on Node >= 22.13 and Bun) with `@vitest/coverage-v8`, targeting >= 90% line coverage and >= 85% branch coverage, plus real cross-process file-cooldown tests and consumer contract tests covering `basho`, `lothendil`, and `telos` shapes.
- **CI:** `.github/workflows/ci.yml` running `typecheck`, `lint`, `test:coverage`, `build`, `npm pack --dry-run`, and tarball import verification on Node 22/24 + Bun.

---

## 7. Assumptions (auto-approved)

1. `kerf` is scoped as a pure ESM TypeScript library (no CJS build, no HTTP daemon in v1).
2. `basho`, `lothendil`, and `telos` are the primary v1 consumer targets; `brrrr` (Claude CLI) and `musy` (Rust/Tauri BYOK mobile/desktop) are intentionally out of scope.
3. Because GitHub Actions CI is currently rate-limited on the user's account, local verification (`typecheck`, `lint`, `test:coverage`, `build`, `npm pack --dry-run`, and tarball import smoke test on both Node and Bun) serves as the authoritative green check while the CI workflow is still authored and committed cleanly.
4. Model IDs (e.g. `deepseek-v4.1-flash`, `gpt-6-luna`, `gpt-6.2-sol`, `claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-opus-5-5`) are caller configuration, not hardcoded restrictions inside Kerf.
5. Embeddings, audio/TTS, and autonomous tool execution loops are v1 non-goals.
