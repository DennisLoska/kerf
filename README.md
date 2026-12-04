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

Pass `session` on `opencodeGo({ session })` or per request to attach `x-opencode-session`.

> [!WARNING]
> **Extra Usage caveat:** Kerf cannot inspect or enforce account-level billing settings. If **Extra Usage** is enabled in the OpenCode Console, OpenCode bills your prepaid balance instead of returning HTTP `429`, so Kerf will not detect quota exhaustion or fall back to OpenAI/Anthropic. Disable Extra Usage (and manage provider-side spending caps independently) if you want quota exhaustion to trigger Kerf fallback. Kerf does not guarantee prevention of provider-side charges.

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

Unpinned requests walk `fallback` (or provider registration order when `fallback` is omitted), skipping unconfigured providers and active cooldowns. Non-eligible errors (`auth`, `policy`, `invalid_request`, `aborted`, `model_not_allowed`) stop immediately.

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
