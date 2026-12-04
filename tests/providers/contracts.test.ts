import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createRouter,
  custom,
  memoryCooldownStore,
  opencodeGo,
} from "../../src/index.js";
import type { Transport } from "../../src/types.js";
import { createRecordingFetch, sseData } from "../helpers/fetch.js";
import { fakeTransport } from "../helpers/fake-transport.js";

const CHAT_MODEL = "deepseek-v4.1-flash";
const REQUEST = { messages: [{ role: "user" as const, content: "hello" }] };
const CHAT_RESPONSE = {
  id: "chatcmpl-test",
  object: "chat.completion",
  created: 1,
  model: CHAT_MODEL,
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};

// Matrix reuse: factories.test.ts and the transport suites cover each built-in
// endpoint/auth/header/response contract; catalog.test.ts, status.test.ts and
// security.test.ts cover refresh, probe and network-free discovery. This file
// exercises public Router lifetime and route-local Go failure behavior.

function customTransport(id: string, transport: Transport) {
  return custom({ id, defaultModel: `${id}-model`, transport });
}

async function collect(stream: AsyncIterable<{ type: string }>): Promise<{ type: string }[]> {
  const events: { type: string }[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

afterEach(() => vi.useRealTimers());

describe("public Router provider contracts", () => {
  it("keeps Go's opaque default session stable over complete, stream, retry and concurrent calls", async () => {
    const fetch = createRecordingFetch([
      { json: CHAT_RESPONSE },
      { sse: [
        sseData({ id: "c", object: "chat.completion.chunk", created: 1, model: CHAT_MODEL, choices: [{ index: 0, delta: { role: "assistant", content: "x" }, finish_reason: null }] }),
        sseData({ id: "c", object: "chat.completion.chunk", created: 1, model: CHAT_MODEL, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
        sseData("[DONE]"),
      ] },
      { json: CHAT_RESPONSE },
      { json: CHAT_RESPONSE },
    ]);
    const backup = fakeTransport({ completions: [{ text: "retried" }] });
    const router = createRouter({
      providers: [opencodeGo({ apiKey: "synthetic", defaultModel: CHAT_MODEL, fetch: fetch.fetch }), customTransport("backup", backup)],
    });

    await router.complete(REQUEST);
    await collect(router.stream(REQUEST));
    await Promise.all([router.complete(REQUEST), router.complete(REQUEST)]);
    const sessions = fetch.requests.map((request) => request.headers["x-opencode-session"]);
    expect(sessions).toHaveLength(4);
    expect(sessions[0]).toEqual(expect.any(String));
    expect(sessions[0]).not.toHaveLength(0);
    expect(new Set(sessions).size).toBe(1);
    expect(fetch.requests.every((request) => request.headers["user-agent"]?.includes("Kerf"))).toBe(true);
  });

  it("uses request session before provider session and keeps generated default out of caller events", async () => {
    const fetch = createRecordingFetch([{ json: CHAT_RESPONSE }, { json: CHAT_RESPONSE }]);
    const router = createRouter({ providers: [opencodeGo({ apiKey: "synthetic", defaultModel: CHAT_MODEL, session: "configured-session", fetch: fetch.fetch })] });
    await router.complete({ ...REQUEST, session: "request-session" });
    await router.complete(REQUEST);
    expect(fetch.requests.map((request) => request.headers["x-opencode-session"])).toEqual([
      "request-session", "configured-session",
    ]);
  });

  it("does not leak Go metadata to another built-in or a custom provider with a Go-like id", async () => {
    const goFetch = createRecordingFetch([{ json: CHAT_RESPONSE }]);
    const otherFetch = createRecordingFetch([{ json: CHAT_RESPONSE }]);
    const other = (await import("../../src/index.js")).openai({ apiKey: "synthetic", id: "opencode-go-copy", defaultModel: "other", fetch: otherFetch.fetch });
    const customProvider = custom({ id: "opencode-go-custom", defaultModel: "custom", transport: fakeTransport({ completions: [{ text: "ok" }] }) });
    const router = createRouter({ providers: [opencodeGo({ apiKey: "synthetic", defaultModel: CHAT_MODEL, fetch: goFetch.fetch }), other, customProvider] });
    await router.complete({ ...REQUEST, provider: "opencode-go-copy", session: "private-session" });
    await router.complete({ ...REQUEST, provider: "opencode-go-custom", session: "private-session" });
    expect(otherFetch.requests[0]?.headers["x-opencode-session"]).toBeUndefined();
    expect(otherFetch.requests[0]?.headers["user-agent"]).not.toContain("Kerf");
  });

  it("normalizes the exact structured Go missing-session 400 as route-local configuration", async () => {
    const fetch = createRecordingFetch([{ json: { type: "error", error: { type: "MissingSessionID", message: "missing session" } }, status: 400 }]);
    const backup = fakeTransport({ completions: [{ text: "fallback" }] });
    const router = createRouter({ providers: [opencodeGo({ apiKey: "synthetic", defaultModel: CHAT_MODEL, fetch: fetch.fetch }), customTransport("backup", backup)], policy: { fallbackOn: ["configuration"] } });
    const completion = await router.complete(REQUEST);
    expect(completion.route.provider).toBe("backup");
  });

  it("maps Go quota errors to rate_limited, honors bounded Retry-After, then skips the cooled Route", async () => {
    vi.useFakeTimers();
    const fetch = createRecordingFetch([
      { json: { error: { name: "GoUsageLimitError", message: "quota" } }, status: 429, headers: { "retry-after": "120" } },
      { json: CHAT_RESPONSE },
    ]);
    const backup = fakeTransport({ completions: [{ text: "fallback" }, { text: "fallback again" }] });
    const cooldowns = memoryCooldownStore();
    const router = createRouter({ providers: [opencodeGo({ apiKey: "synthetic", defaultModel: CHAT_MODEL, fetch: fetch.fetch }), customTransport("backup", backup)], cooldowns, policy: { maxCooldownMs: 2_000 } });
    await router.complete(REQUEST);
    expect((await cooldowns.list())[0]?.until).toBeLessThanOrEqual(Date.now() + 2_000);
    await router.complete(REQUEST);
    expect(fetch.requests).toHaveLength(1);
    expect(backup.completionRequests).toHaveLength(2);
  });

  it("keeps generic 400 and message-only error text terminal under default fallback", async () => {
    const fetch = createRecordingFetch([{ json: { error: { message: "GoUsageLimitError" } }, status: 400 }]);
    const backup = fakeTransport({ completions: [{ text: "must not run" }] });
    const router = createRouter({ providers: [opencodeGo({ apiKey: "synthetic", defaultModel: CHAT_MODEL, fetch: fetch.fetch }), customTransport("backup", backup)] });
    await expect(router.complete(REQUEST)).rejects.toMatchObject({ code: "invalid_request" });
    expect(backup.completionRequests).toHaveLength(0);
  });
});

describe("OpenCode Go client identification metadata", () => {
  it("reuses the same generated session after a retried provider error", async () => {
    const fetch = createRecordingFetch([
      { json: { error: { message: "unavailable" } }, status: 503 },
      { json: CHAT_RESPONSE },
    ]);
    const router = createRouter({
      providers: [opencodeGo({ apiKey: "synthetic-secret-key", defaultModel: CHAT_MODEL, fetch: fetch.fetch })],
      policy: { cooldownOn: [], retry: { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0 } },
    });

    await router.complete(REQUEST);

    const sessions = fetch.requests.map((request) => request.headers["x-opencode-session"]);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]).toEqual(expect.any(String));
    expect(sessions[1]).toBe(sessions[0]);
    expect(sessions[0]).not.toContain("synthetic-secret-key");
  });

  it("gives separate Router lifetimes distinct opaque sessions", async () => {
    const first = createRecordingFetch([{ json: CHAT_RESPONSE }]);
    const second = createRecordingFetch([{ json: CHAT_RESPONSE }]);
    await createRouter({ providers: [opencodeGo({ apiKey: "synthetic", defaultModel: CHAT_MODEL, fetch: first.fetch })] }).complete(REQUEST);
    await createRouter({ providers: [opencodeGo({ apiKey: "synthetic", defaultModel: CHAT_MODEL, fetch: second.fetch })] }).complete(REQUEST);

    const a = first.requests[0]?.headers["x-opencode-session"];
    const b = second.requests[0]?.headers["x-opencode-session"];
    expect(a).toEqual(expect.any(String));
    expect(b).toEqual(expect.any(String));
    expect(a).not.toBe(b);
  });

  it("keeps the generated session out of the provider config", () => {
    const config = opencodeGo({ apiKey: "synthetic", defaultModel: CHAT_MODEL });
    createRouter({ providers: [config] });
    expect(config.session).toBeUndefined();
  });

  it("sends the Kerf user-agent over the anthropic messages protocol", async () => {
    const fetch = createRecordingFetch([{ json: {
      id: "msg_test", type: "message", role: "assistant", model: "claude-haiku-5-5",
      content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    } }]);
    const router = createRouter({ providers: [opencodeGo({ apiKey: "synthetic", defaultModel: "claude-haiku-5-5", fetch: fetch.fetch })] });
    await router.complete(REQUEST);
    expect(fetch.requests[0]?.headers["user-agent"]).toMatch(/^Kerf\//);
    expect(fetch.requests[0]?.headers["x-opencode-session"]).toEqual(expect.any(String));
  });

  it("preserves an explicit provider or Router user-agent", async () => {
    const providerFetch = createRecordingFetch([{ json: CHAT_RESPONSE }]);
    const routerFetch = createRecordingFetch([{ json: CHAT_RESPONSE }]);
    await createRouter({ providers: [opencodeGo({ apiKey: "synthetic", defaultModel: CHAT_MODEL, fetch: providerFetch.fetch, headers: { "User-Agent": "Telos/1.0" } })] }).complete(REQUEST);
    await createRouter({ headers: { "user-agent": "Lothendil/2.0" }, providers: [opencodeGo({ apiKey: "synthetic", defaultModel: CHAT_MODEL, fetch: routerFetch.fetch })] }).complete(REQUEST);
    expect(providerFetch.requests[0]?.headers["user-agent"]).toBe("Telos/1.0");
    expect(routerFetch.requests[0]?.headers["user-agent"]).toBe("Lothendil/2.0");
  });

  it("keeps the Kerf version in sync with package.json", async () => {
    const { KERF_USER_AGENT, KERF_VERSION } = await import("../../src/providers/opencode-go.js");
    const { readFile } = await import("node:fs/promises");
    const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
    expect(KERF_VERSION).toBe(pkg.version);
    expect(KERF_USER_AGENT).toBe(`Kerf/${pkg.version}`);
  });
});

describe("OpenCode Go structured MissingSessionID diagnostics", () => {
  const MESSAGES_MODEL = "claude-haiku-5-5";
  const SECRET = "synthetic-secret-key";
  const RAW_MESSAGE = "raw-provider-detail-should-not-leak";
  const nested = (field: "type" | "code") => ({ type: "error", error: { [field]: "MissingSessionID", message: RAW_MESSAGE } });
  const topLevel = (field: "type" | "code") => ({ [field]: "MissingSessionID", message: RAW_MESSAGE });

  function goRouter(model: string, fetch: typeof globalThis.fetch, events: unknown[] = [], terminal = false) {
    return createRouter({
      providers: [opencodeGo({ apiKey: SECRET, defaultModel: model, fetch })],
      hooks: { onEvent: (event) => events.push(event) },
      ...(terminal ? { policy: { fallbackOn: [], cooldownOn: [], retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 } } } : {}),
    });
  }

  async function failure(run: () => Promise<unknown>): Promise<Record<string, unknown>> {
    try {
      await run();
    } catch (error) {
      return error as Record<string, unknown>;
    }
    throw new Error("expected failure");
  }

  function expectRedacted(error: unknown, events: unknown[], session?: string): void {
    const serialized = JSON.stringify({ error, message: (error as Error).message, events });
    expect(serialized).not.toContain(RAW_MESSAGE);
    expect(serialized).not.toContain(SECRET);
    if (session !== undefined) expect(serialized).not.toContain(session);
  }

  for (const [protocol, model] of [["openai-chat", CHAT_MODEL], ["anthropic-messages", MESSAGES_MODEL]] as const) {
    for (const [shape, body] of [
      ["nested type", nested("type")],
      ["nested code", nested("code")],
      ["top-level type", topLevel("type")],
      ["top-level code", topLevel("code")],
    ] as const) {
      it(`maps ${shape} over ${protocol} complete to route-local configuration without leaking`, async () => {
        const fetch = createRecordingFetch([{ json: body, status: 400 }]);
        const events: unknown[] = [];
        const error = await failure(() => goRouter(model, fetch.fetch, events).complete(REQUEST));
        expect(error).toMatchObject({ code: "configuration", status: 400, route: { provider: "opencode-go", model } });
        expectRedacted(error, events, fetch.requests[0]?.headers["x-opencode-session"]);
      });
    }

    it(`maps HTTP 400 MissingSessionID over ${protocol} stream to configuration`, async () => {
      const fetch = createRecordingFetch([{ json: nested("type"), status: 400 }]);
      const events: unknown[] = [];
      const error = await failure(() => collect(goRouter(model, fetch.fetch, events).stream(REQUEST)));
      expect(error).toMatchObject({ code: "configuration", status: 400 });
      expectRedacted(error, events);
    });

    it(`keeps near-miss Go 400 bodies over ${protocol} on generic invalid_request`, async () => {
      for (const body of [
        { type: "error", error: { type: "missingsessionid", message: "x" } },
        { type: "error", error: { type: "MissingSessionId" } },
        { type: "error", error: { type: " MissingSessionID " } },
        { type: "error", error: { message: "MissingSessionID" } },
        { message: "MissingSessionID" },
        { type: "error", error: { name: "MissingSessionID" } },
      ]) {
        const fetch = createRecordingFetch([{ json: body, status: 400 }]);
        await expect(goRouter(model, fetch.fetch).complete(REQUEST)).rejects.toMatchObject({ code: "invalid_request" });
      }
      const text = createRecordingFetch([{ text: "MissingSessionID", status: 400 }]);
      await expect(goRouter(model, text.fetch).complete(REQUEST)).rejects.toMatchObject({ code: "invalid_request" });
    });

    it(`keeps generic status semantics for exact MissingSessionID on non-400 statuses over ${protocol}`, async () => {
      for (const [status, code] of [[422, "invalid_request"], [404, "invalid_request"], [401, "auth"], [429, "rate_limited"], [503, "provider_unavailable"]] as const) {
        const fetch = createRecordingFetch([{ json: nested("type"), status }]);
        await expect(goRouter(model, fetch.fetch, [], true).complete(REQUEST)).rejects.toMatchObject({ code, status });
      }
    });
  }

  it("maps a pre-output Messages SSE MissingSessionID error event to configuration", async () => {
    const fetch = createRecordingFetch([{ sse: [`event: error\n${sseData(nested("type"))}`] }]);
    const events: unknown[] = [];
    const error = await failure(() => collect(goRouter(MESSAGES_MODEL, fetch.fetch, events).stream(REQUEST)));
    expect(error).toMatchObject({ code: "configuration" });
    expectRedacted(error, events);
  });

  it("maps a pre-output Chat SSE MissingSessionID error chunk to configuration", async () => {
    const fetch = createRecordingFetch([{ sse: [sseData({ error: { type: "MissingSessionID", message: RAW_MESSAGE } })] }]);
    const events: unknown[] = [];
    const error = await failure(() => collect(goRouter(CHAT_MODEL, fetch.fetch, events).stream(REQUEST)));
    expect(error).toMatchObject({ code: "configuration" });
    expectRedacted(error, events);
  });

  it("keeps an unknown SSE error type on its existing generic mapping", async () => {
    const chat = createRecordingFetch([{ sse: [sseData({ error: { type: "MissingSession", message: "x" } })] }]);
    await expect(collect(goRouter(CHAT_MODEL, chat.fetch).stream(REQUEST))).rejects.toMatchObject({ code: "internal" });
    const messages = createRecordingFetch([{ sse: [`event: error\n${sseData({ type: "error", error: { type: "missingsessionid" } })}`] }]);
    await expect(collect(goRouter(MESSAGES_MODEL, messages.fetch).stream(REQUEST))).rejects.toMatchObject({ code: "internal" });
  });

  it("does not apply Go classification to other provider kinds, even with Go-like ids or URLs", async () => {
    const { anthropic, openai, openaiCompatible } = await import("../../src/index.js");
    const cases = [
      openai({ apiKey: SECRET, defaultModel: "m", fetch: createRecordingFetch([{ json: nested("type"), status: 400 }]).fetch }),
      anthropic({ apiKey: SECRET, defaultModel: "m", fetch: createRecordingFetch([{ json: nested("type"), status: 400 }]).fetch }),
      openaiCompatible({ id: "opencode-go", apiKey: SECRET, baseURL: "https://opencode.ai/inference/go/openai/v1", defaultModel: "m", fetch: createRecordingFetch([{ json: topLevel("type"), status: 400 }]).fetch }),
    ];
    for (const provider of cases) {
      await expect(createRouter({ providers: [provider] }).complete(REQUEST)).rejects.toMatchObject({ code: "invalid_request" });
    }
    const customGo = custom({
      id: "opencode-go",
      defaultModel: "m",
      transport: fakeTransport({ completions: [{ error: new (await import("../../src/index.js")).KerfError("invalid_request", { status: 400 }) }] }),
    });
    await expect(createRouter({ providers: [customGo] }).complete(REQUEST)).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("keeps configuration terminal under default policy and falls back only when opted in", async () => {
    const fetch = createRecordingFetch([{ json: nested("type"), status: 400 }]);
    const backup = fakeTransport({ completions: [{ text: "must not run" }] });
    const router = createRouter({ providers: [opencodeGo({ apiKey: SECRET, defaultModel: CHAT_MODEL, fetch: fetch.fetch }), customTransport("backup", backup)] });
    await expect(router.complete(REQUEST)).rejects.toMatchObject({ code: "configuration" });
    expect(backup.completionRequests).toHaveLength(0);
  });
});

describe("OpenCode Go MissingSessionID stream Fallback boundaries", () => {
  const chunk = (content: string) => sseData({ id: "c", object: "chat.completion.chunk", created: 1, model: CHAT_MODEL, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] });

  it("falls back from a pre-output stream configuration failure only when opted in", async () => {
    const fetch = createRecordingFetch([{ json: { type: "error", error: { type: "MissingSessionID" } }, status: 400 }]);
    const backup = fakeTransport({ streamScripts: [[{ type: "start" }, { type: "text-delta", text: "fallback" }, { type: "finish" }]] });
    const router = createRouter({ providers: [opencodeGo({ apiKey: "synthetic", defaultModel: CHAT_MODEL, fetch: fetch.fetch }), customTransport("backup", backup)], policy: { fallbackOn: ["configuration"] } });
    const events = await collect(router.stream(REQUEST));
    expect(events.some((event) => event.type === "text-delta")).toBe(true);
    expect(backup.streamRequests).toHaveLength(1);
  });

  it("never replays a caller-visible partial stream after an in-stream MissingSessionID event", async () => {
    const fetch = createRecordingFetch([{ sse: [chunk("partial"), sseData({ error: { type: "MissingSessionID" } })] }]);
    const backup = fakeTransport({ streamScripts: [[{ type: "start" }, { type: "text-delta", text: "must not run" }, { type: "finish" }]] });
    const router = createRouter({ providers: [opencodeGo({ apiKey: "synthetic", defaultModel: CHAT_MODEL, fetch: fetch.fetch }), customTransport("backup", backup)], policy: { fallbackOn: ["configuration"] } });
    const seen: { type: string }[] = [];
    await expect((async () => { for await (const event of router.stream(REQUEST)) seen.push(event); })()).rejects.toMatchObject({ code: "configuration" });
    expect(seen.some((event) => event.type === "text-delta")).toBe(true);
    expect(backup.streamRequests).toHaveLength(0);
  });
});

describe("built-in Provider metadata matrix", () => {
  it("sends documented endpoint/auth per kind and Go metadata only on actual Go kind", async () => {
    const { anthropic, lmstudio, openai, openaiCompatible } = await import("../../src/index.js");
    const anthropicBody = { id: "msg", type: "message", role: "assistant", model: "m", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
    const cases = [
      { make: (f: typeof globalThis.fetch) => openai({ apiKey: "sk-synthetic", defaultModel: "m", fetch: f }), body: CHAT_RESPONSE, url: "https://api.openai.com/v1/chat/completions", auth: ["authorization", "Bearer sk-synthetic"], go: false },
      { make: (f: typeof globalThis.fetch) => anthropic({ apiKey: "sk-synthetic", defaultModel: "m", fetch: f }), body: anthropicBody, url: "https://api.anthropic.com/v1/messages", auth: ["x-api-key", "sk-synthetic"], go: false },
      { make: (f: typeof globalThis.fetch) => openaiCompatible({ id: "compat", apiKey: "sk-synthetic", baseURL: "https://compat.example/v1", defaultModel: "m", fetch: f }), body: CHAT_RESPONSE, url: "https://compat.example/v1/chat/completions", auth: ["authorization", "Bearer sk-synthetic"], go: false },
      { make: (f: typeof globalThis.fetch) => lmstudio({ defaultModel: "m", fetch: f }), body: CHAT_RESPONSE, url: "http://127.0.0.1:1234/v1/chat/completions", auth: ["authorization", "Bearer local"], go: false },
      { make: (f: typeof globalThis.fetch) => opencodeGo({ apiKey: "sk-synthetic", defaultModel: CHAT_MODEL, fetch: f }), body: CHAT_RESPONSE, url: "https://opencode.ai/inference/go/openai/v1/chat/completions", auth: ["authorization", "Bearer sk-synthetic"], go: true },
      { make: (f: typeof globalThis.fetch) => opencodeGo({ apiKey: "sk-synthetic", defaultModel: "claude-haiku-5-5", fetch: f }), body: anthropicBody, url: "https://opencode.ai/inference/go/anthropic/v1/messages", auth: ["x-api-key", "sk-synthetic"], go: true },
    ] as const;
    for (const entry of cases) {
      const fetch = createRecordingFetch([{ json: entry.body }]);
      await createRouter({ providers: [entry.make(fetch.fetch)] }).complete({ ...REQUEST, session: "caller-session" });
      const request = fetch.requests[0];
      expect(request?.url).toBe(entry.url);
      expect(request?.headers[entry.auth[0]]).toBe(entry.auth[1]);
      expect(request?.headers["x-opencode-session"]).toBe(entry.go ? "caller-session" : undefined);
      expect(request?.headers["user-agent"]?.startsWith("Kerf/") ?? false).toBe(entry.go);
    }
  });
});

describe("OpenCode Go Router-lifetime default session", () => {
  it("shares one opaque default session across every Go provider registration in a Router", async () => {
    const first = createRecordingFetch([{ json: CHAT_RESPONSE }]);
    const second = createRecordingFetch([{ json: CHAT_RESPONSE }]);
    const router = createRouter({
      providers: [
        opencodeGo({ apiKey: "synthetic", defaultModel: CHAT_MODEL, fetch: first.fetch }),
        opencodeGo({ id: "go-secondary", apiKey: "synthetic", defaultModel: CHAT_MODEL, fetch: second.fetch }),
      ],
    });
    await router.complete({ ...REQUEST, provider: "opencode-go" });
    await router.complete({ ...REQUEST, provider: "go-secondary" });
    const a = first.requests[0]?.headers["x-opencode-session"];
    const b = second.requests[0]?.headers["x-opencode-session"];
    expect(a).toEqual(expect.any(String));
    expect(a).not.toHaveLength(0);
    expect(b).toBe(a);
  });

  it("preserves nonempty explicit request and provider sessions per registration over the shared default", async () => {
    const first = createRecordingFetch([{ json: CHAT_RESPONSE }, { json: CHAT_RESPONSE }, { json: CHAT_RESPONSE }]);
    const second = createRecordingFetch([{ json: CHAT_RESPONSE }]);
    const router = createRouter({
      providers: [
        opencodeGo({ apiKey: "synthetic", defaultModel: CHAT_MODEL, fetch: first.fetch }),
        opencodeGo({ id: "go-secondary", session: "configured", apiKey: "synthetic", defaultModel: CHAT_MODEL, fetch: second.fetch }),
      ],
    });
    await router.complete({ ...REQUEST, provider: "opencode-go", session: "request-session" });
    await router.complete({ ...REQUEST, provider: "opencode-go", session: "   " });
    await router.complete({ ...REQUEST, provider: "opencode-go" });
    await router.complete({ ...REQUEST, provider: "go-secondary" });
    const sessions = first.requests.map((request) => request.headers["x-opencode-session"]);
    expect(sessions[0]).toBe("request-session");
    expect(sessions[1]).toEqual(expect.any(String));
    expect(sessions[1]).not.toBe("request-session");
    expect(sessions[2]).toBe(sessions[1]);
    expect(second.requests[0]?.headers["x-opencode-session"]).toBe("configured");
  });
});

describe("OpenCode Go MissingSessionID outer envelope beside nested error details", () => {
  const MESSAGES_MODEL = "claude-haiku-5-5";
  const SECRET = "synthetic-secret-key";
  const RAW = "raw-envelope-detail-should-not-leak";
  // The OpenAI SDK keeps only `body.error` when it is present, discarding the
  // outer identifier; Kerf must still see the exact top-level type/code.
  const envelopes = [
    ["top-level type + nested error object", { type: "MissingSessionID", error: { message: RAW } }],
    ["top-level code + nested error object", { code: "MissingSessionID", error: { type: "error", message: RAW } }],
    ["top-level type + string error detail", { type: "MissingSessionID", error: RAW }],
  ] as const;

  function goRouter(model: string, fetch: typeof globalThis.fetch, events: unknown[] = []) {
    return createRouter({
      providers: [opencodeGo({ apiKey: SECRET, defaultModel: model, fetch })],
      hooks: { onEvent: (event) => events.push(event) },
    });
  }

  async function failure(run: () => Promise<unknown>): Promise<Record<string, unknown>> {
    try {
      await run();
    } catch (error) {
      return error as Record<string, unknown>;
    }
    throw new Error("expected failure");
  }

  function expectRedacted(error: unknown, events: unknown[]): void {
    const serialized = JSON.stringify({ error, message: (error as Error).message, events });
    expect(serialized).not.toContain(RAW);
    expect(serialized).not.toContain(SECRET);
  }

  function chunkedSseFetch(parts: readonly string[]): typeof globalThis.fetch {
    return () => {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const part of parts) controller.enqueue(encoder.encode(part));
          controller.close();
        },
      });
      return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }));
    };
  }

  for (const [protocol, model] of [["openai-chat", CHAT_MODEL], ["anthropic-messages", MESSAGES_MODEL]] as const) {
    for (const [shape, body] of envelopes) {
      it(`maps HTTP 400 ${shape} over ${protocol} complete and stream to configuration without leaking`, async () => {
        const complete = createRecordingFetch([{ json: body, status: 400 }]);
        const completeEvents: unknown[] = [];
        const completeError = await failure(() => goRouter(model, complete.fetch, completeEvents).complete(REQUEST));
        expect(completeError).toMatchObject({ code: "configuration", status: 400, route: { provider: "opencode-go", model } });
        expectRedacted(completeError, completeEvents);

        const stream = createRecordingFetch([{ json: body, status: 400 }]);
        const streamEvents: unknown[] = [];
        const streamError = await failure(() => collect(goRouter(model, stream.fetch, streamEvents).stream(REQUEST)));
        expect(streamError).toMatchObject({ code: "configuration", status: 400 });
        expectRedacted(streamError, streamEvents);
      });
    }

    it(`keeps near-miss outer envelopes over ${protocol} on generic invalid_request`, async () => {
      for (const body of [
        { type: "missingsessionid", error: { message: "x" } },
        { type: "MissingSessionId", error: { message: "x" } },
        { code: " MissingSessionID ", error: { message: "x" } },
        { message: "MissingSessionID", error: { message: "x" } },
        { name: "MissingSessionID", error: { message: "x" } },
        { error: { message: "MissingSessionID" }, detail: "MissingSessionID" },
      ]) {
        const fetch = createRecordingFetch([{ json: body, status: 400 }]);
        await expect(goRouter(model, fetch.fetch).complete(REQUEST)).rejects.toMatchObject({ code: "invalid_request" });
      }
    });

    it(`keeps generic status semantics for an exact outer envelope on non-400 statuses over ${protocol}`, async () => {
      for (const [status, code] of [[422, "invalid_request"], [401, "auth"], [429, "rate_limited"], [503, "provider_unavailable"]] as const) {
        const fetch = createRecordingFetch([{ json: envelopes[0][1], status }]);
        const router = createRouter({
          providers: [opencodeGo({ apiKey: SECRET, defaultModel: model, fetch: fetch.fetch })],
          policy: { fallbackOn: [], cooldownOn: [], retry: { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 } },
        });
        await expect(router.complete(REQUEST)).rejects.toMatchObject({ code, status });
      }
    });
  }

  for (const [label, frame] of [
    ["data chunk", sseData(envelopes[0][1])],
    ["event: error", `event: error\n${sseData(envelopes[1][1])}`],
  ] as const) {
    it(`maps a pre-output Chat SSE outer-envelope ${label} to configuration without leaking`, async () => {
      const fetch = createRecordingFetch([{ sse: [frame] }]);
      const events: unknown[] = [];
      const error = await failure(() => collect(goRouter(CHAT_MODEL, fetch.fetch, events).stream(REQUEST)));
      expect(error).toMatchObject({ code: "configuration" });
      expectRedacted(error, events);
    });
  }

  it("maps a pre-output Messages SSE outer-envelope error event to configuration", async () => {
    const fetch = createRecordingFetch([{ sse: [`event: error\n${sseData({ type: "MissingSessionID", error: { type: "api_error", message: RAW } })}`] }]);
    const events: unknown[] = [];
    const error = await failure(() => collect(goRouter(MESSAGES_MODEL, fetch.fetch, events).stream(REQUEST)));
    expect(error).toMatchObject({ code: "configuration" });
    expectRedacted(error, events);
  });

  it("recognizes a Chat SSE outer envelope split across arbitrary byte chunks", async () => {
    const fetch = chunkedSseFetch(["da", "ta: {\"type\":\"Missing", "SessionID\",\"error\":{\"message\":\"", RAW, "\"}}\r", "\n\r\n"]);
    const events: unknown[] = [];
    const error = await failure(() => collect(goRouter(CHAT_MODEL, fetch, events).stream(REQUEST)));
    expect(error).toMatchObject({ code: "configuration" });
    expectRedacted(error, events);
  });

  it("ignores SSE comments, ids and empty frames while scanning, including an unterminated final event", async () => {
    const envelope = JSON.stringify(envelopes[0][1]);
    for (const parts of [
      [": keepalive\n", "\n", "id: 1\nretry: 10\n", `event: message\ndata: ${envelope}\n\n`],
      [`data: ${envelope}`],
      [`data: ${envelope}\r`],
    ]) {
      const error = await failure(() => collect(goRouter(CHAT_MODEL, chunkedSseFetch(parts)).stream(REQUEST)));
      expect(error).toMatchObject({ code: "configuration" });
    }
  });

  it("stops scanning at malformed JSON or [DONE] and keeps generic mapping", async () => {
    const malformed = chunkedSseFetch(["data: {\"type\":\"MissingSessionID\",\"error\":\n\n"]);
    await expect(collect(goRouter(CHAT_MODEL, malformed).stream(REQUEST))).rejects.toMatchObject({ code: "internal" });
    const afterDone = chunkedSseFetch([
      sseData({ id: "c", object: "chat.completion.chunk", created: 1, model: CHAT_MODEL, choices: [{ index: 0, delta: { role: "assistant", content: "x" }, finish_reason: "stop" }] }),
      sseData("[DONE]"),
      sseData(envelopes[0][1]),
    ]);
    const events = await collect(goRouter(CHAT_MODEL, afterDone).stream(REQUEST));
    expect(events.at(-1)?.type).toBe("finish");
  });

  it("classifies only the first SDK-thrown Chat SSE error event", async () => {
    const fetch = createRecordingFetch([{ sse: [
      sseData({ error: { type: "server_error", message: "x" } }),
      sseData(envelopes[0][1]),
    ] }]);
    await expect(collect(goRouter(CHAT_MODEL, fetch.fetch).stream(REQUEST))).rejects.toMatchObject({ code: "internal" });
  });

  it("passes Chat SSE content mentioning error through unchanged", async () => {
    const delta = (content: string) => sseData({ id: "c", object: "chat.completion.chunk", created: 1, model: CHAT_MODEL, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] });
    const fetch = chunkedSseFetch([
      delta("\"error\": MissingSessionID"),
      delta(" done").slice(0, 7), delta(" done").slice(7),
      sseData({ id: "c", object: "chat.completion.chunk", created: 1, model: CHAT_MODEL, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
      sseData("[DONE]"),
    ]);
    const events = await collect(goRouter(CHAT_MODEL, fetch).stream(REQUEST));
    const text = events.filter((event) => event.type === "text-delta").map((event) => (event as { text?: string }).text).join("");
    expect(text).toBe("\"error\": MissingSessionID done");
  });

  it("never replays caller-visible output after an in-stream outer-envelope event", async () => {
    const chunk = sseData({ id: "c", object: "chat.completion.chunk", created: 1, model: CHAT_MODEL, choices: [{ index: 0, delta: { role: "assistant", content: "partial" }, finish_reason: null }] });
    const fetch = createRecordingFetch([{ sse: [chunk, sseData(envelopes[0][1])] }]);
    const backup = fakeTransport({ streamScripts: [[{ type: "start" }, { type: "text-delta", text: "must not run" }, { type: "finish" }]] });
    const router = createRouter({ providers: [opencodeGo({ apiKey: SECRET, defaultModel: CHAT_MODEL, fetch: fetch.fetch }), customTransport("backup", backup)], policy: { fallbackOn: ["configuration"] } });
    const seen: { type: string }[] = [];
    await expect((async () => { for await (const event of router.stream(REQUEST)) seen.push(event); })()).rejects.toMatchObject({ code: "configuration" });
    expect(seen.some((event) => event.type === "text-delta")).toBe(true);
    expect(backup.streamRequests).toHaveLength(0);
  });

  it("inspects Chat SSE by the serialized stream request, whatever the response content-type says", async () => {
    for (const headers of [{}, { "content-type": "application/json" }, { "content-type": "text/plain" }] as Record<string, string>[]) {
      const fetch: typeof globalThis.fetch = () => {
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(sseData(envelopes[0][1])));
            controller.close();
          },
        });
        return Promise.resolve(new Response(body, { status: 200, headers }));
      };
      const events: unknown[] = [];
      const error = await failure(() => collect(goRouter(CHAT_MODEL, fetch, events).stream(REQUEST)));
      expect(error).toMatchObject({ code: "configuration" });
      expectRedacted(error, events);
    }
  });

  // An upstream that sends `first`, then never closes nor watches the request
  // signal: only a cancel propagated through the wrapper can reach its reader.
  function openEndedFetch(status: number, first: string) {
    const upstream = { cancelled: false, reason: undefined as unknown };
    const fetch: typeof globalThis.fetch = () => {
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) return new Promise<void>(() => undefined);
          sent = true;
          controller.enqueue(new TextEncoder().encode(first));
          return undefined;
        },
        cancel(reason) {
          upstream.cancelled = true;
          upstream.reason = reason;
        },
      }, { highWaterMark: 0 });
      return Promise.resolve(new Response(body, { status, headers: { "content-type": status === 200 ? "text/event-stream" : "application/json" } }));
    };
    return { fetch, upstream };
  }

  async function settle(upstream: { cancelled: boolean }): Promise<void> {
    for (let attempt = 0; attempt < 50 && !upstream.cancelled; attempt += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
    }
  }

  it("cancels an open-ended Chat SSE upstream and times out promptly through the wrapper", async () => {
    const chunk = sseData({ id: "c", object: "chat.completion.chunk", created: 1, model: CHAT_MODEL, choices: [{ index: 0, delta: { role: "assistant", content: "partial" }, finish_reason: null }] });
    const { fetch, upstream } = openEndedFetch(200, chunk);
    const started = performance.now();
    const error = await failure(() => collect(goRouter(CHAT_MODEL, fetch).stream({ ...REQUEST, timeoutMs: 40 })));
    expect(error).toMatchObject({ code: "timeout" });
    expect(performance.now() - started).toBeLessThan(1_000);
    await settle(upstream);
    expect(upstream.cancelled).toBe(true);
  });

  it("cancels an open-ended HTTP 400 upstream and times out promptly through the wrapper", async () => {
    for (const run of [
      (router: ReturnType<typeof goRouter>) => router.complete({ ...REQUEST, timeoutMs: 40 }),
      (router: ReturnType<typeof goRouter>) => collect(router.stream({ ...REQUEST, timeoutMs: 40 })),
    ]) {
      const { fetch, upstream } = openEndedFetch(400, "{\"type\":\"MissingSessionID\",\"error\":{\"message\":\"");
      const started = performance.now();
      const error = await failure(() => run(goRouter(CHAT_MODEL, fetch)));
      expect(error).toMatchObject({ code: "timeout" });
      expect(performance.now() - started).toBeLessThan(1_000);
      await settle(upstream);
      expect(upstream.cancelled).toBe(true);
    }
  });

  it("does not apply outer-envelope classification to other kinds with Go-like ids or URLs", async () => {
    const { openai, openaiCompatible } = await import("../../src/index.js");
    for (const provider of [
      openai({ apiKey: SECRET, defaultModel: "m", fetch: createRecordingFetch([{ json: envelopes[0][1], status: 400 }]).fetch }),
      openaiCompatible({ id: "opencode-go", apiKey: SECRET, baseURL: "https://opencode.ai/inference/go/openai/v1", defaultModel: "m", fetch: createRecordingFetch([{ json: envelopes[1][1], status: 400 }]).fetch }),
    ]) {
      await expect(createRouter({ providers: [provider] }).complete(REQUEST)).rejects.toMatchObject({ code: "invalid_request" });
    }
    const compat = openaiCompatible({ id: "opencode-go", apiKey: SECRET, baseURL: "https://opencode.ai/inference/go/openai/v1", defaultModel: "m", fetch: createRecordingFetch([{ sse: [sseData(envelopes[0][1])] }]).fetch });
    await expect(collect(createRouter({ providers: [compat] }).stream(REQUEST))).rejects.toMatchObject({ code: "internal" });
  });
});

describe("OpenCode Go Router-lifetime session across every request path", () => {
  const MESSAGES_MODEL = "claude-haiku-5-5";
  const messagesBody = (text: string) => ({
    id: "msg_test", type: "message", role: "assistant", model: MESSAGES_MODEL,
    content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  });
  const chatBody = (content: string) => ({
    ...CHAT_RESPONSE,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  });
  const answer = {
    name: "answer",
    jsonSchema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
    validate: (value: unknown) => value as { answer: string },
  };
  // Identical discovery bodies, so concurrent catalog/status order cannot matter.
  const MODELS = { data: [{ id: CHAT_MODEL, display_name: "chat" }, { id: MESSAGES_MODEL, display_name: "messages" }] };

  it("keeps one session and Kerf user-agent over both Protocols, completeObject, refreshed Catalog and status probes", async () => {
    const fetch = createRecordingFetch([
      { json: CHAT_RESPONSE },
      { json: messagesBody("ok") },
      { sse: [
        sseData({ id: "c", object: "chat.completion.chunk", created: 1, model: CHAT_MODEL, choices: [{ index: 0, delta: { role: "assistant", content: "x" }, finish_reason: null }] }),
        sseData({ id: "c", object: "chat.completion.chunk", created: 1, model: CHAT_MODEL, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
        sseData("[DONE]"),
      ] },
      { json: chatBody("{\"answer\":\"chat\"}") },
      { json: messagesBody("{\"answer\":\"messages\"}") },
      { json: MODELS },
      { json: MODELS },
      { json: MODELS },
      { json: MODELS },
    ]);
    const models = [{ id: CHAT_MODEL }, { id: MESSAGES_MODEL }];
    const router = createRouter({
      providers: [
        opencodeGo({ apiKey: "synthetic", defaultModel: CHAT_MODEL, models, fetch: fetch.fetch }),
        opencodeGo({ id: "go-messages", apiKey: "synthetic", defaultModel: MESSAGES_MODEL, models, fetch: fetch.fetch }),
      ],
    });

    await router.complete({ ...REQUEST, provider: "opencode-go", model: CHAT_MODEL });
    await router.complete({ ...REQUEST, provider: "opencode-go", model: MESSAGES_MODEL });
    await collect(router.stream({ ...REQUEST, provider: "opencode-go", model: CHAT_MODEL }));
    const chatObject = await router.completeObject({ ...REQUEST, provider: "opencode-go", model: CHAT_MODEL, schema: answer });
    const messagesObject = await router.completeObject({ ...REQUEST, provider: "opencode-go", model: MESSAGES_MODEL, schema: answer });
    expect(chatObject.value).toEqual({ answer: "chat" });
    expect(messagesObject.value).toEqual({ answer: "messages" });
    const catalog = await router.listModels({ refresh: true });
    const status = await router.status({ probe: true });
    expect(catalog.models.length).toBeGreaterThan(0);
    expect(status.providers.map((entry) => entry.health)).toEqual(["ready", "ready"]);
    fetch.assertExhausted();

    const paths = fetch.requests.map((request) => new URL(request.url).pathname);
    expect(paths.slice(0, 5)).toEqual([
      "/inference/go/openai/v1/chat/completions",
      "/inference/go/anthropic/v1/messages",
      "/inference/go/openai/v1/chat/completions",
      "/inference/go/openai/v1/chat/completions",
      "/inference/go/anthropic/v1/messages",
    ]);
    expect([...paths.slice(5)].sort()).toEqual([
      "/inference/go/anthropic/v1/models",
      "/inference/go/anthropic/v1/models",
      "/inference/go/openai/v1/models",
      "/inference/go/openai/v1/models",
    ]);
    const sessions = fetch.requests.map((request) => request.headers["x-opencode-session"]);
    expect(sessions).toHaveLength(9);
    expect(sessions[0]).toEqual(expect.any(String));
    expect(sessions[0]).not.toHaveLength(0);
    expect(new Set(sessions)).toEqual(new Set([sessions[0]]));
    expect(fetch.requests.map((request) => request.headers["user-agent"])).toEqual(Array(9).fill(expect.stringMatching(/^Kerf\//)));
  });
});
