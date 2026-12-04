import { describe, expect, it } from "vitest";

import {
  hasOpenCodeGoMissingSessionEnvelope,
  withOpenCodeGoEnvelopeInspection,
} from "../../src/transports/opencode-go-envelope.js";

const URL = "https://opencode.ai/zen/go/v1/chat/completions";
const ENVELOPE = JSON.stringify({ type: "MissingSessionID", error: { message: "detail" } });

function controlledBody() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const state = { cancelled: false, reason: undefined as unknown };
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel(reason) {
      state.cancelled = true;
      state.reason = reason;
    },
  });
  return {
    body,
    state,
    push: (text: string) => controller.enqueue(encoder.encode(text)),
    close: () => controller.close(),
  };
}

function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error(`not settled within ${ms}ms`)), ms)),
  ]);
}

describe("OpenCode Go envelope inspection wrapper", () => {
  it("hands an HTTP 400 over before its body ends and marks it during the consumer's own read", async () => {
    const upstream = controlledBody();
    upstream.push(ENVELOPE.slice(0, 9));
    const fetch = withOpenCodeGoEnvelopeInspection(() =>
      Promise.resolve(new Response(upstream.body, { status: 400, headers: { "content-type": "application/json" } })),
    );
    const response = await within(fetch(URL, { method: "POST", body: "{}" }), 200);
    expect(hasOpenCodeGoMissingSessionEnvelope(response.headers)).toBe(false);
    const text = response.text();
    upstream.push(ENVELOPE.slice(9));
    upstream.close();
    expect(await text).toBe(ENVELOPE);
    expect(response.status).toBe(400);
    expect(hasOpenCodeGoMissingSessionEnvelope(response.headers)).toBe(true);
  });

  it("propagates a consumer cancel of an HTTP 400 body to the upstream reader", async () => {
    const upstream = controlledBody();
    const fetch = withOpenCodeGoEnvelopeInspection(() => Promise.resolve(new Response(upstream.body, { status: 400 })));
    const response = await within(fetch(URL, { method: "POST", body: "{}" }), 200);
    const reason = new Error("consumer gone");
    await response.body?.cancel(reason);
    expect(upstream.state).toEqual({ cancelled: true, reason });
  });

  it("propagates the request signal to an HTTP 400 upstream that ignores it", async () => {
    const upstream = controlledBody();
    const abort = new AbortController();
    const fetch = withOpenCodeGoEnvelopeInspection(() => Promise.resolve(new Response(upstream.body, { status: 400 })));
    const response = await within(fetch(URL, { method: "POST", body: "{}", signal: abort.signal }), 200);
    const text = response.text();
    const reason = new Error("deadline");
    abort.abort(reason);
    await expect(within(text, 200)).rejects.toBe(reason);
    expect(upstream.state).toEqual({ cancelled: true, reason });
  });

  it("leaves a non-stream request's success response untouched even when labeled as an event stream", async () => {
    const original = new Response(ENVELOPE, { status: 200, headers: { "content-type": "text/event-stream" } });
    const fetch = withOpenCodeGoEnvelopeInspection(() => Promise.resolve(original));
    for (const body of [JSON.stringify({ model: "m", messages: [] }), JSON.stringify({ model: "m", stream: false }), JSON.stringify({ messages: [{ stream: true }] })]) {
      expect(await fetch(URL, { method: "POST", body })).toBe(original);
    }
  });

  it("chooses SSE inspection from the serialized stream flag, including an escaped property name", async () => {
    for (const body of [JSON.stringify({ model: "m", stream: true }), "{\"model\":\"m\",\"\\u0073tream\":true}"]) {
      const fetch = withOpenCodeGoEnvelopeInspection(() =>
        Promise.resolve(new Response(`data: ${ENVELOPE}\n\n`, { status: 200 })),
      );
      const response = await fetch(URL, { method: "POST", body });
      expect(await response.text()).toBe(`data: ${ENVELOPE}\n\n`);
      expect(hasOpenCodeGoMissingSessionEnvelope(response.headers)).toBe(true);
    }
  });
});
