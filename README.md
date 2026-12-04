# kerf

> One sharp interface for the models you use. Compose providers, declare your preferences, and let Kerf handle the routing.

[![npm version](https://img.shields.io/npm/v/kerf)](https://www.npmjs.com/package/kerf)
[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[![CI](https://github.com/DennisLoska/kerf/actions/workflows/ci.yml/badge.svg)](https://github.com/DennisLoska/kerf/actions/workflows/ci.yml)

---

## Why Kerf

- **One normalized surface** — talk to OpenAI, Anthropic, OpenCode Go, LM Studio, OpenAI-compatible servers, and custom transports through a single `Router` contract (`complete`, `stream`, `completeObject`, `listModels`, `status`).
- **Deliberate, quota-aware fallback** — routes follow an explicit ladder, fall back only on eligible error codes, and respect per-route or per-quota cooldowns instead of hammering rate-limited upstreams.
- **No daemon required** — share cooldown state across local CLI runs, workers, or scripts with an atomic file store (`fileCooldownStore()`), with zero background proxy or server process.
- **Caller-owned validation** — `completeObject` accepts any JSON Schema + validator function (Zod, Valibot, ArkType, Ajv, or plain TypeScript) with zero schema-library lock-in.
- **Small dependency footprint** — `openai` is the sole runtime dependency. Pure ESM, strict TypeScript.

---

## Installation

```bash
npm install kerf
```

```bash
bun add kerf
```

---

## Quickstart

Build a router with the fluent builder:

```ts
import {
  anthropic,
  fileCooldownStore,
  kerf,
  openai,
  opencodeGo,
} from "kerf";

const router = kerf()
  .use(
    opencodeGo({
      defaultModel: "gpt-6-luna",
      allow: ["gpt-6-luna", "claude-haiku-5-5", "claude-sonnet-5-5"],
    }),
  )
  .use(
    openai({
      defaultModel: "gpt-6.2-sol",
      allow: ["gpt-6-luna", "gpt-6.2-sol"],
    }),
  )
  .use(
    anthropic({
      defaultModel: "claude-sonnet-5-5",
      allow: ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"],
    }),
  )
  .fallback("opencode-go", "openai", "anthropic")
  .cooldowns(fileCooldownStore())
  .timeout(30_000)
  .build();

const completion = await router.complete({
  messages: [{ role: "user", content: "Summarize the diff in two sentences." }],
});

console.log(completion.route); // { provider: "opencode-go", model: "gpt-6-luna" }
console.log(completion.text);
```

---

## Declarative Configuration

`kerf(config)` and `createRouter(config)` accept the same `RouterConfig` object for config-driven setups:

```ts
import {
  anthropic,
  createRouter,
  fileCooldownStore,
  kerf,
  openai,
  opencodeGo,
} from "kerf";

const config = {
  providers: [
    opencodeGo({
      defaultModel: "gpt-6-luna",
      allow: ["gpt-6-luna", "claude-haiku-5-5", "claude-sonnet-5-5"],
    }),
    openai({
      defaultModel: "gpt-6.2-sol",
      allow: ["gpt-6-luna", "gpt-6.2-sol"],
    }),
    anthropic({
      defaultModel: "claude-sonnet-5-5",
      allow: ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"],
    }),
  ],
  fallback: ["opencode-go", "openai", "anthropic"],
  cooldowns: fileCooldownStore(),
  timeoutMs: 30_000,
};

const router = kerf(config);
// equivalent: const router = createRouter(config);
```

---

## Providers

Every provider helper returns a typed `ProviderConfig`. Optional `id` defaults to the provider kind (except `lmstudio`, which defaults to `"lmstudio"`).

| Helper | Default `id` | Default endpoint | Credential resolution |
| --- | --- | --- | --- |
| `opencodeGo(config)` | `"opencode-go"` | `https://opencode.ai/inference/go/{openai,anthropic}/v1` | `apiKey` → `OPENCODE_API_KEY` → auth file |
| `openai(config)` | `"openai"` | `https://api.openai.com/v1` | `apiKey` → `OPENAI_API_KEY` |
| `anthropic(config)` | `"anthropic"` | `https://api.anthropic.com/v1` | `apiKey` → `ANTHROPIC_API_KEY` |
| `lmstudio(config)` | `"lmstudio"` | `http://127.0.0.1:1234/v1` | `apiKey` → `"local"` |
| `openaiCompatible(config)` | `"openai-compatible"` | `config.baseURL` (required) | `apiKey` → `"local"` |
| `custom(config)` | `config.id` (required) | caller-supplied `transport` | managed by `transport` |

```ts
import { custom, kerf, lmstudio, openaiCompatible } from "kerf";

const router = kerf()
  .use(lmstudio({ defaultModel: "qwen3-coder-30b" }))
  .use(
    openaiCompatible({
      id: "vllm",
      baseURL: "http://127.0.0.1:8000/v1",
      defaultModel: "local-model",
    }),
  )
  .use(
    custom({
      id: "mock",
      defaultModel: "stub-v1",
      transport: {
        async complete({ route }) {
          return { route, text: "ok", toolCalls: [], finishReason: "stop" };
        },
        async *stream({ route }) {
          yield { type: "start", route };
          yield { type: "text-delta", text: "ok" };
          yield { type: "finish", route, reason: "stop" };
        },
      },
    }),
  )
  .build();
```

---

## OpenCode Go Setup & Extra Usage Caveat

### Credentials

`opencodeGo()` resolves credentials in strict order:

1. `config.apiKey`
2. `process.env.OPENCODE_API_KEY`
3. `~/.local/share/opencode/auth.json` (or `config.authFile`), reading `parsed["opencode-go"].key`

### Protocol Routing (Go vs. Zen)

OpenCode Go routes requests to two Go endpoints — never `/zen/v1/`:

- OpenAI Chat protocol (`"openai-chat"`): `https://opencode.ai/inference/go/openai/v1` (`openaiBaseURL`)
- Anthropic Messages protocol (`"anthropic-messages"`): `https://opencode.ai/inference/go/anthropic/v1` (`anthropicBaseURL`)

Protocol resolution order for a model:

1. Explicit `protocols` map on `opencodeGo({ protocols: { ... } })`
2. Matching entry's `protocol` in `models`
3. Built-in heuristic (`claude-*` → `"anthropic-messages"`, otherwise `"openai-chat"`), unless `strictProtocols: true` is set, which throws `KerfError("configuration")` for unmapped models.

### Sessions & Client Identification

OpenCode Go [requires a stable session ID](https://opencode.ai/docs/console/harnesses/) in `x-opencode-session` and asks clients to [identify themselves with their own user agent](https://opencode.ai/docs/console/go/). Kerf sends both on every OpenCode Go request (both Protocols, `complete` and `stream`):

- **Session precedence:** a nonempty per-request `session` → a nonempty `opencodeGo({ session })` → a Router default. Blank or whitespace-only values are ignored.
- **Router default:** each `Router` instance generates **one** opaque random ID (never derived from credentials) and shares it across every OpenCode Go registration in that Router. It is never regenerated per call, Attempt, Retry, Fallback, Cooldown, quota failure, `complete`/`stream`, or concurrent request, and is never written back into your provider config or surfaced in errors or hooks. Separate `Router` instances get separate defaults.
- Callers with independent conversations should pass their own `session` per request (or use separate `Router` instances); the default identifies the Router lifetime, not a conversation, and is not a quota reset mechanism.
- **User agent:** `Kerf/<version>` unless a `user-agent` header is configured on the provider or Router; explicit values always win.
- Go metadata is attached only to providers whose actual kind is `opencode-go` — never to `openai`, `anthropic`, `openai-compatible`, `lmstudio`, or `custom` providers, whatever their `id` or `baseURL`. Per-request `headers` cannot override `x-opencode-session` or credentials.

### OpenCode Go Error Diagnostics

| Go response | `KerfError.code` | Default policy effect |
| --- | --- | --- |
| HTTP `400` with exact structured `MissingSessionID` as `type` or `code` (top-level, including beside nested error details, or nested in the documented `{ "type": "error", "error": { ... } }` envelope) | `configuration` (route-local, `status: 400`) | Terminal; falls back only if you opt in with `fallbackOn: [..., "configuration"]` |
| The same exact identifier in a pre-output stream error event (for Chat, the first event the OpenAI SDK throws on: `event: error` or a payload with an `error` field) | `configuration` | As above; never replays a stream after caller-visible output |
| HTTP `429` (e.g. `GoUsageLimitError`) | `rate_limited` with bounded `Retry-After` | Fallback + Cooldown (unchanged) |
| Any other 4xx/5xx, near-miss identifiers (case or whitespace variants, `name`, message text) | Generic HTTP mapping (see audit below) | Unchanged |

Matching is exact and structured; message text is never inspected, the raw response body is never exposed on errors or hooks, and the rule applies only to providers whose actual kind is `opencode-go`. With the Router default session above, `MissingSessionID` indicates an integration problem (e.g. a proxy stripping the header), not a caller request error.

> [!WARNING]
> **Extra Usage caveat:** Kerf cannot inspect or enforce account-level billing settings. If **Extra Usage** is enabled in the OpenCode Console, OpenCode bills your prepaid balance instead of returning HTTP `429`, so Kerf will not detect quota exhaustion or fall back to OpenAI/Anthropic. Disable Extra Usage (and manage provider-side spending caps independently) if you want quota exhaustion to trigger Kerf fallback. Kerf does not guarantee prevention of provider-side charges.

---

## Provider Contract Audit

Audit of every registered Provider kind, Protocol, and request path (`complete`, `stream`, `completeObject`, `listModels`, `status`). No live traffic or credentials are used by the test suite; behavior is pinned with recorded `fetch` fixtures.

| Provider | Protocol / endpoint | Auth & defaults | Kerf-added metadata | Official docs |
| --- | --- | --- | --- | --- |
| `openai` | OpenAI Chat, `https://api.openai.com/v1/chat/completions` | `Authorization: Bearer` from `apiKey` → `OPENAI_API_KEY`; SDK retries disabled (`maxRetries: 0`); ambient `OPENAI_CUSTOM_HEADERS` ignored | none | [Chat Completions](https://platform.openai.com/docs/api-reference/chat), [error codes](https://platform.openai.com/docs/guides/error-codes) |
| `anthropic` | Anthropic Messages, `https://api.anthropic.com/v1/messages` | `x-api-key` from `apiKey` → `ANTHROPIC_API_KEY`; `anthropic-version: 2023-06-01` unless `anthropicVersion` set | none | [Messages](https://docs.anthropic.com/en/api/messages), [errors](https://docs.anthropic.com/en/api/errors), [versioning](https://docs.anthropic.com/en/api/versioning) |
| `openaiCompatible` | OpenAI Chat, `config.baseURL` (required; missing or blank rejected with `configuration` when the Router is created) | `Bearer` from `apiKey`, else `"local"`; always considered configured | none | [OpenAI Chat Completions](https://platform.openai.com/docs/api-reference/chat) |
| `lmstudio` | OpenAI Chat, `http://127.0.0.1:1234/v1` | `Bearer` from `apiKey`, else `"local"` | none | [LM Studio OpenAI compatibility](https://lmstudio.ai/docs/app/api/endpoints/openai) |
| `opencodeGo` | OpenAI Chat `…/inference/go/openai/v1` or Anthropic Messages `…/inference/go/anthropic/v1`, chosen per model (see Protocol Routing) | `apiKey` → `OPENCODE_API_KEY` → auth file; Chat uses `Bearer`, Messages uses `x-api-key` | `x-opencode-session`, `user-agent: Kerf/<version>` (see Sessions) | [Go](https://opencode.ai/docs/console/go/), [Harnesses & sessions](https://opencode.ai/docs/console/harnesses/) |
| `custom` | Caller `Transport` (interface unchanged) | Owned by the transport; always considered configured | none — Kerf never adds headers or sessions | — |

**Generic error normalization** (both Protocols, all kinds, unchanged by this audit): abort → `aborted`; network failure → `provider_unavailable`; `408` → `timeout`; `429` → `rate_limited` (+ bounded `Retry-After`); `5xx` including `529` → `provider_unavailable`; `401`/`403` → `auth` (documented policy codes → `policy`); `400`/`422` → `invalid_request`, except documented policy codes → `policy` and unsupported-parameter codes → `unsupported_capability`; other `4xx` → `invalid_request`. Anthropic-format stream `error` events map `rate_limit_error` → `rate_limited`, `overloaded_error`/`api_error` → `provider_unavailable`, `timeout_error` → `timeout`, `authentication_error`/`permission_error` → `auth`, `invalid_request_error`/`not_found_error`/`request_too_large` → `invalid_request`, documented policy types → `policy`; unknown → `internal`. A `custom` transport's thrown `KerfError` keeps its code; any other thrown value becomes `internal`. Errors carry only `code`, `route`, `status`, and `retryAfterMs` — never raw provider bodies or credentials.

**Discovery, status probe, and structured output contracts** (pinned by recorded fixtures; no live queries):

| Provider | `listModels({ refresh: true })` request → response | `status({ probe: true })` | `completeObject` request → response |
| --- | --- | --- | --- |
| `openai`, `openaiCompatible`, `lmstudio` | `GET {baseURL}/models` via the OpenAI SDK (`maxRetries: 0`); reads the **first page only** of `data[]`, keeps entries with a non-empty string `id`, `protocol: "openai-chat"` unless overridden by the declared model; `name`/`capabilities` come only from your declared `models` | Same `GET /models`; SDK success (including successful response parsing) → `ready`; errors, including malformed JSON, → `unreachable` | `json_schema` → `response_format: { type: "json_schema", json_schema: { name, schema } }`; `json_object` → `response_format: { type: "json_object" }` plus an appended user instruction containing the schema; `prompt` → instruction only. The assistant `content` text is JSON-extracted and passed to your `schema.validate` |
| `anthropic` | `GET {baseURL}/models` with `x-api-key` and `anthropic-version`, redirects rejected; reads the **first page only** (no `limit`/`after_id`, so Anthropic's default page size applies); `display_name` → `name` unless declared; `protocol: "anthropic-messages"` unless overridden by the declared model | Same `GET /models`; non-redirect `2xx` → `ready`, otherwise `unreachable` (body discarded) | Messages has no `response_format`: `json_schema` and `json_object` fail locally with `unsupported_capability` **before any request** and are memoized, so only `prompt` mode (appended instruction) is sent. Text content blocks are JSON-extracted and validated |
| `opencodeGo` | The registration's `defaultModel` selects the discovery endpoint: `…/go/openai/v1/models` (Chat) or `…/go/anthropic/v1/models` (Messages), with the respective pagination and response-field rules above. Each discovered model's Protocol is resolved independently by the `protocols` map, declared model, or model-name inference; register a second Go provider to discover the other endpoint. Requests carry the Router session and `user-agent` | As discovery, on the `defaultModel` Protocol | Per requested model's Protocol (Chat or Messages rules above); requests carry the Router session and `user-agent` |
| `custom` | `transport.listModels?.({ signal })`, else none | `transport.probe?.({ signal })`, else `unknown` | `responseFormat` is passed to your transport; throw `unsupported_capability` to advance modes |

Limits common to all kinds: `listModels()` and `status()` without `refresh`/`probe` make no requests; a refresh failure (including auth, quota, or Go `MissingSessionID`) leaves that provider's catalog at its declared models and never throws per provider; a probe failure reports `unreachable`; both respect `timeoutMs`/`signal`. Discovery and probes never consume Retry, Fallback, or Cooldown. `completeObject` validation failures map to `invalid_output`; mode-skip memoization is per `(provider, model)` and per Router.

**OpenCode Go envelope detection on Chat:** the OpenAI SDK keeps only `body.error` when an error body has one, discarding outer fields. For the actual `opencode-go` kind only, Kerf inspects HTTP `400` bodies and event-stream bytes through a cancellation-aware pass-through at its own `fetch` boundary as the SDK consumes them, marking only responses with the exact identifier; no response bytes are rewritten or logged, and raw bodies are not retained. Messages parses error bodies itself and needs no boundary inspection.

**Session lifetime & overrides:** only OpenCode Go uses sessions; see [Sessions & Client Identification](#sessions--client-identification).

**Explicitly unchanged:** Route selection, Pinned Routes, Retry, Fallback eligibility (`fallbackOn`), Cooldown (`cooldownOn`, `defaultCooldownMs`, `maxCooldownMs`), `maxAttempts`, quota scopes, and Deadline handling are untouched by provider diagnostics. The only effect of the OpenCode Go diagnostic is that a `MissingSessionID` failure reports `configuration` instead of `invalid_request`; whether that falls back remains your `fallbackOn` choice, and it never triggers Cooldown. Only `rate_limited`, `provider_unavailable`, and `timeout` are eligible Cooldown reasons, even when other codes appear in `cooldownOn`.

---

## Fallback Ladder & Allowlists

### Default Policy

| Option | Default |
| --- | --- |
| `fallbackOn` | `["rate_limited", "provider_unavailable", "timeout"]` |
| `cooldownOn` | `["rate_limited", "provider_unavailable"]` |
| `defaultCooldownMs` | `60_000` |
| `maxCooldownMs` | `86_400_000` |
| `maxAttempts` | `8` |
| `retry` | `{ maxRetries: 0, baseDelayMs: 250, maxDelayMs: 2_000 }` |

Unpinned requests walk `fallback` (or provider registration order when `fallback` is omitted), skipping unconfigured providers and active cooldowns. By default, non-eligible errors (`auth`, `policy`, `invalid_request`, `configuration`, `aborted`, `model_not_allowed`) stop immediately.

### Pinned Routes vs. `fallback: true`

Specifying `provider`, `model`, or `"provider/model"` pins the request to that route:

```ts
// Pinned: never falls back to another provider on failure
await router.complete({
  provider: "anthropic",
  model: "claude-opus-5-5",
  messages: [{ role: "user", content: "Review this patch." }],
});

// Explicitly allow fallback to the remaining ladder after the preferred route
await router.complete({
  model: "opencode-go/claude-sonnet-5-5",
  fallback: true,
  messages: [{ role: "user", content: "Draft release notes." }],
});
```

Passing `fallback: false` with no explicit `provider` or `model` override pins the request to the first provider on the ladder (using its `defaultModel`), with no fallback to later providers.

When `model` is passed without `provider` or a `"provider/"` prefix, Kerf searches only providers in the configured fallback ladder (not unregistered or off-ladder providers) and resolves the owning provider from their `defaultModel`, `models`, and `allow` rules — throwing `KerfError("route_unresolved")` if zero or multiple ladder providers match.

### Allowlists

`allow` accepts exact strings, `*` wildcards, `RegExp`, or `(model: string) => boolean` predicates. Kerf checks allowlists **before any network request**, throwing `ModelNotAllowedError` on mismatch, and rejects configs whose `defaultModel` violates `allow`.

```ts
openai({
  defaultModel: "gpt-6.2-sol",
  allow: ["gpt-6-*", /^gpt-6\.2-/, (m) => m.endsWith("-luna")],
});
```

---

## Streaming

`router.stream()` returns an `AsyncIterable<StreamEvent>` with normalized event types:

- `start` — selected `route`
- `text-delta` — incremental assistant text
- `reasoning-delta` — incremental reasoning text (when `reasoning: "preserve"`, the default)
- `reasoning-activity` — `{ active: true | false }` transitions, emitted even when `reasoning: "strip"` suppresses reasoning text and `<think>...</think>` blocks
- `tool-call-delta` — incremental tool call fragments (`index`, `id`, `name`, `argumentsDelta`)
- `tool-call` — assembled `ToolCall` (`id`, `name`, `arguments`)
- `finish` — terminal `route`, `reason`, and optional `usage`

**No-splicing guarantee:** Kerf may fall back before a route emits any event, but once the first `StreamEvent` has been yielded to the caller, Kerf will never splice a second provider's stream onto it. Any mid-stream error terminates the stream directly.

**Stream deadline:** `timeoutMs` (30s / `30_000` ms by default) bounds the **entire** stream duration from request start through `finish`. For long streamed generations, configure a higher per-router or per-request `timeoutMs` (e.g. `timeoutMs: 120_000`) and pair it with an explicit `AbortSignal` (`signal`) when caller-controlled cancellation is needed.

```ts
const controller = new AbortController();

for await (const event of router.stream({
  messages: [{ role: "user", content: "Explain event loop phases." }],
  reasoning: "strip",
  timeoutMs: 120_000,
  signal: controller.signal,
})) {
  switch (event.type) {
    case "reasoning-activity":
      if (event.active) process.stderr.write("thinking...\n");
      break;
    case "text-delta":
      process.stdout.write(event.text);
      break;
    case "tool-call":
      console.log("tool:", event.toolCall.name, event.toolCall.arguments);
      break;
    case "finish":
      console.log("\ndone:", event.route, event.reason, event.usage);
      break;
  }
}
```

---

## Structured Output (`completeObject`)

`completeObject` walks a structured mode order — `"json_schema"` → `"json_object"` → `"prompt"` (customizable via `modes`) — and memoizes per `(provider, model)` which modes returned `unsupported_capability` so subsequent calls skip straight to a working mode. Validation is entirely caller-owned via `schema.validate(value)`.

```ts
import { z } from "zod";

const ReleaseNotes = z.object({
  title: z.string(),
  breaking: z.boolean(),
  highlights: z.array(z.string()),
});

const { value, mode, completion } = await router.completeObject({
  messages: [{ role: "user", content: "Summarize v0.1.0 release notes." }],
  schema: {
    name: "release_notes",
    jsonSchema: z.toJSONSchema(ReleaseNotes),
    validate: (raw) => ReleaseNotes.parse(raw),
  },
});

console.log(mode, completion.route, value.title);
```

---

## Multimodal Input & Tools

### Multimodal Content Parts

Pass structured `ContentPart[]` in `messages` for text, images (`base64` or `url`), and files such as PDFs:

```ts
const completion = await router.complete({
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "Compare the diagram and spec." },
        {
          type: "image",
          mediaType: "image/png",
          source: { type: "base64", data: pngBase64 },
        },
        {
          type: "image",
          source: { type: "url", url: "https://example.com/chart.png" },
        },
        {
          type: "file",
          mediaType: "application/pdf",
          filename: "spec.pdf",
          source: { type: "base64", data: pdfBase64 },
        },
      ],
    },
  ],
});
```

### Caller-Owned Tool Execution

Kerf passes tool definitions to the model and normalizes returned `ToolCall`s; your application owns execution and loop control:

```ts
const first = await router.complete({
  messages: [{ role: "user", content: "Check the weather in Berlin." }],
  tools: [
    {
      name: "get_weather",
      description: "Fetch current weather for a city.",
      inputSchema: {
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
      },
    },
  ],
  toolChoice: "auto",
});

if (first.toolCalls.length > 0) {
  const call = first.toolCalls[0]!;
  const result = await runWeatherTool(JSON.parse(call.arguments));

  const followUp = await router.complete({
    provider: first.route.provider,
    model: first.route.model,
    messages: [
      { role: "user", content: "Check the weather in Berlin." },
      { role: "assistant", content: first.text, toolCalls: first.toolCalls },
      { role: "tool", toolCallId: call.id, content: JSON.stringify(result) },
    ],
  });
  console.log(followUp.text);
}
```

---

## Cooldown Stores

- `memoryCooldownStore()` — in-process store (used automatically when `cooldowns` is omitted).
- `fileCooldownStore(options?)` — daemonless JSON store shared across local processes.
  - Default path: `${XDG_CACHE_HOME:-~/.cache}/kerf/cooldowns.json` (override with `path`).
  - Uses a lock file (`lockTimeoutMs`, default `2_000` ms) plus `0o600` temp-file atomic rename.
- **Custom `quotaScope`:** by default cooldowns key on provider ID. Supply `quotaScope: (route) => string` on a provider to group or split cooldown buckets (for example, per model or per shared org key).
- **Disk-error resilience:** Kerf wraps the configured store with a local in-memory overlay. If the backing store throws on `get`, `set`, or `list`, Kerf emits `{ type: "cooldown-store-error", operation }` via `hooks.onEvent` and continues protecting the current process in memory.

```ts
import { fileCooldownStore, kerf, openai } from "kerf";

const router = kerf()
  .use(
    openai({
      defaultModel: "gpt-6.2-sol",
      quotaScope: (route) => `${route.provider}:${route.model}`,
    }),
  )
  .cooldowns(fileCooldownStore({ path: "/tmp/app-kerf-cooldowns.json" }))
  .build();
```

---

## Custom `fetch` (SSRF / Egress Policy)

Pass `fetch` on any built-in provider config to enforce outbound host allowlists, SSRF rules, corporate proxies, or deterministic test stubs. Every HTTP call made by built-in providers — `complete`, `stream`, `listModels`, and `probe` — routes through your `fetch` function.

```ts
const allowedHosts = new Set(["api.openai.com", "api.anthropic.com"]);

const guardedFetch: typeof fetch = (input, init) => {
  const url = new URL(
    typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
  );
  if (!allowedHosts.has(url.hostname)) {
    throw new Error(`Blocked egress host: ${url.hostname}`);
  }
  return fetch(input, { ...init, redirect: "error" });
};

const router = kerf()
  .use(openai({ defaultModel: "gpt-6.2-sol", fetch: guardedFetch }))
  .build();
```

Setting `redirect: "error"` (or `redirect: "manual"` and rejecting `3xx` responses) prevents redirect-based SSRF and credential forwarding to disallowed hosts.

---

## Errors & Observability

All router failures normalize to `KerfError` (or its subclasses):

- `KerfError` — carries `code` (`ErrorCode`), optional `route`, `status`, `retryAfterMs`, and a sanitized `toJSON()` that strips credentials/paths from URL-shaped route identifiers.
- `ModelNotAllowedError` — thrown before network calls when a model fails a provider's `allow` rules (`code: "model_not_allowed"`).
- `RoutesExhaustedError` — thrown when all routes fail or are skipped (`code: "routes_exhausted"`), exposing a frozen, sanitized `attempts: readonly AttemptFailure[]`.

Attach `RouterHooks` to observe routing without affecting execution (hook errors are caught and isolated):

```ts
import { KerfError, ModelNotAllowedError, RoutesExhaustedError } from "kerf";

const router = kerf()
  .use(openai({ defaultModel: "gpt-6.2-sol" }))
  .hooks({
    onFallback(event) {
      console.warn(`fallback ${event.from.provider} -> ${event.to.provider} (${event.reason})`);
    },
    onEvent(event) {
      if (event.type === "cooldown-set") {
        console.warn("cooldown:", event.cooldown);
      }
    },
  })
  .build();

try {
  await router.complete({ messages: [{ role: "user", content: "ping" }] });
} catch (error) {
  if (error instanceof RoutesExhaustedError) {
    console.error(error.toJSON(), error.attempts);
  } else if (error instanceof ModelNotAllowedError || error instanceof KerfError) {
    console.error(error.toJSON());
  }
}
```

---

## Catalog & Status

Both inspection methods are **offline by default**:

```ts
// Offline catalog: configured defaultModel + declared models with allowlist flags
const offlineCatalog = await router.listModels();

// Refresh remote models from configured providers (or a single provider)
const freshCatalog = await router.listModels({ provider: "openai", refresh: true });

// Offline status: configured flag, defaultModel, active cooldowns, health: "unknown"
const offlineStatus = await router.status();

// Active probe: checks reachability ("ready" | "unreachable" | "unknown")
const liveStatus = await router.status({ probe: true, timeoutMs: 5_000 });
```

---

## API Reference

### Root Exports (`kerf`)

| Export | Kind | Description |
| --- | --- | --- |
| `kerf()` / `kerf(config)` | Function | Returns a `RouterBuilder` with no args, or a `Router` when given a `RouterConfig`. |
| `createRouter(config)` | Function | Creates a `Router` directly from a `RouterConfig`. |
| `opencodeGo(config)` | Function | OpenCode Go provider config (`kind: "opencode-go"`). |
| `openai(config)` | Function | OpenAI provider config (`kind: "openai"`). |
| `anthropic(config)` | Function | Anthropic provider config (`kind: "anthropic"`). |
| `lmstudio(config)` | Function | LM Studio preset (`kind: "openai-compatible"`, default `http://127.0.0.1:1234/v1`). |
| `openaiCompatible(config)` | Function | Generic OpenAI-compatible provider config (`kind: "openai-compatible"`). |
| `custom(config)` | Function | Custom `Transport` provider config (`kind: "custom"`). |
| `memoryCooldownStore()` | Function | In-memory `CooldownStore`. |
| `fileCooldownStore(options?)` | Function | Cross-process file-backed `CooldownStore`. |
| `KerfError` | Class | Base normalized error with `code`, `route`, `status`, `retryAfterMs`, `toJSON()`. |
| `ModelNotAllowedError` | Class | `KerfError` subclass for allowlist rejections. |
| `RoutesExhaustedError` | Class | `KerfError` subclass carrying sanitized `attempts`. |

### Core Types

| Type | Purpose |
| --- | --- |
| `Router`, `RouterBuilder`, `RouterConfig` | Router surface, fluent builder, and declarative config. |
| `ProviderConfig`, `OpenCodeGoConfig`, `OpenAIConfig`, `AnthropicConfig`, `CompatibleConfig`, `CustomProviderConfig` | Provider configuration contracts. |
| `CompletionRequest`, `Completion`, `Message`, `ContentPart`, `BinarySource` | Normalized request, message, and response types. |
| `StreamEvent`, `FinishReason`, `Usage` | Streaming events and token accounting. |
| `ToolDefinition`, `ToolChoice`, `ToolCall` | Tool calling definitions and normalized invocations. |
| `StructuredSchema`, `StructuredRequest`, `StructuredCompletion`, `StructuredMode`, `ResponseFormat` | Structured output contracts. |
| `RoutingPolicy`, `Route`, `ModelMatcher`, `RouterHooks`, `RouterEvent`, `FallbackEvent`, `AttemptFailure` | Routing policy, allowlists, and observability. |
| `Cooldown`, `CooldownStore`, `FileCooldownStoreOptions` | Cooldown state and persistence options. |
| `Catalog`, `CatalogModel`, `CatalogOptions`, `RouterStatus`, `ProviderStatus`, `StatusOptions` | Catalog and health inspection. |
| `Transport`, `TransportRequest`, `Protocol`, `ErrorCode`, `KerfErrorOptions` | Custom transport and error primitives. |

---

## Runtime Support & Development

- **Runtimes:** Node.js `>= 22.13.0` and Bun.
- **Module format:** Pure ESM (`"type": "module"`).

```bash
npm ci
npm run typecheck      # TypeScript strict check
npm run lint           # ESLint across src, tests, and scripts
npm run test           # Build + Vitest suite
npm run test:coverage  # Build + Vitest with V8 coverage (>=90% lines, >=85% branches)
npm run build          # Emit dist/ ESM JS, .d.ts, and source maps
npm run verify:package # Pack tarball, inspect contents, install & smoke-test in Node + tsc
npm run verify:package -- --bun # Same installed-tarball verification plus Bun runtime smoke test
```

MIT License — see [LICENSE](./LICENSE).
