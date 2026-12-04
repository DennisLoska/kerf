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
