import { describe, expect, it } from "vitest";

import {
  hasOpenCodeGoMissingSessionEnvelope,
  withOpenCodeGoEnvelopeInspection,
} from "../../src/transports/opencode-go-envelope.js";

const URL = "https://opencode.ai/zen/go/v1/chat/completions";
const ENVELOPE = JSON.stringify({ type: "MissingSessionID", error: { message: "detail" } });

function controlledBody(cancelResult?: Promise<void>) {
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
      return cancelResult;
    },
  });
  return {
    body,
    state,
    push: (text: string) => controller.enqueue(encoder.encode(text)),
    close: () => controller.close(),
    error: (reason: unknown) => controller.error(reason),
  };
}

function trackListeners(signal: AbortSignal) {
  const added: unknown[] = [];
  const removed: unknown[] = [];
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = ((type: string, listener: EventListener, options?: AddEventListenerOptions) => {
    added.push(listener);
    add(type, listener, options);
  }) as typeof signal.addEventListener;
  signal.removeEventListener = ((type: string, listener: EventListener) => {
    removed.push(listener);
    remove(type, listener);
  }) as typeof signal.removeEventListener;
  return { added, removed };
}

/** Lets a settled upstream cancel run its follow-up callbacks. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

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

  it("propagates a request signal aborted while the consumer's read is already pending upstream", async () => {
    const upstream = controlledBody();
    const abort = new AbortController();
    const fetch = withOpenCodeGoEnvelopeInspection(() => Promise.resolve(new Response(upstream.body, { status: 400 })));
    const response = await within(fetch(URL, { method: "POST", body: "{}", signal: abort.signal }), 200);
    const reader = response.body!.getReader();
    upstream.push("{\"type\":");
    expect((await within(reader.read(), 200)).value).toEqual(new TextEncoder().encode("{\"type\":"));
    const pending = reader.read();
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    const reason = new Error("deadline");
    abort.abort(reason);
    await expect(within(pending, 200)).rejects.toBe(reason);
    expect(upstream.state).toEqual({ cancelled: true, reason });
  });

  it("releases the request signal once an HTTP 400 body ends", async () => {
    const abort = new AbortController();
    const { added, removed } = trackListeners(abort.signal);
    const fetch = withOpenCodeGoEnvelopeInspection(() => Promise.resolve(new Response(ENVELOPE, { status: 400 })));
    const response = await fetch(URL, { method: "POST", body: "{}", signal: abort.signal });
    expect(await response.text()).toBe(ENVELOPE);
    expect(hasOpenCodeGoMissingSessionEnvelope(response.headers)).toBe(true);
    expect(added).toHaveLength(1);
    expect(removed).toEqual(added);
  });

  it("releases the upstream reader lock once an HTTP 400 body ends", async () => {
    const upstream = controlledBody();
    const fetch = withOpenCodeGoEnvelopeInspection(() => Promise.resolve(new Response(upstream.body, { status: 400 })));
    const response = await within(fetch(URL, { method: "POST", body: "{}" }), 200);
    const text = response.text();
    upstream.push(ENVELOPE);
    upstream.close();
    expect(await within(text, 200)).toBe(ENVELOPE);
    expect(upstream.body.locked).toBe(false);
  });

  it("releases the upstream reader lock after a consumer cancel", async () => {
    const upstream = controlledBody();
    const fetch = withOpenCodeGoEnvelopeInspection(() => Promise.resolve(new Response(upstream.body, { status: 400 })));
    const response = await within(fetch(URL, { method: "POST", body: "{}" }), 200);
    await response.body?.cancel(new Error("consumer gone"));
    expect(upstream.body.locked).toBe(false);
  });

  it("releases the upstream reader lock after a consumer cancel races a pending upstream read", async () => {
    const upstream = controlledBody();
    const fetch = withOpenCodeGoEnvelopeInspection(() => Promise.resolve(new Response(upstream.body, { status: 400 })));
    const response = await within(fetch(URL, { method: "POST", body: "{}" }), 200);
    const reader = response.body!.getReader();
    const pending = reader.read();
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    const reason = new Error("consumer gone");
    await within(reader.cancel(reason), 200);
    expect((await within(pending, 200)).done).toBe(true);
    await settle();
    expect(upstream.state).toEqual({ cancelled: true, reason });
    expect(upstream.body.locked).toBe(false);
  });

  it("releases the upstream reader lock after a request abort races a pending upstream read", async () => {
    const upstream = controlledBody();
    const abort = new AbortController();
    const fetch = withOpenCodeGoEnvelopeInspection(() => Promise.resolve(new Response(upstream.body, { status: 400 })));
    const response = await within(fetch(URL, { method: "POST", body: "{}", signal: abort.signal }), 200);
    const pending = response.body!.getReader().read();
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    const reason = new Error("deadline");
    abort.abort(reason);
    await expect(within(pending, 200)).rejects.toBe(reason);
    await settle();
    expect(upstream.state).toEqual({ cancelled: true, reason });
    expect(upstream.body.locked).toBe(false);
  });

  it.each(["abort", "cancel"] as const)("releases the upstream lock on %s while cancellation cleanup is still pending", async (mode) => {
    let finishCancel!: () => void;
    const cleanup = new Promise<void>((resolve) => { finishCancel = resolve; });
    const upstream = controlledBody(cleanup);
    const abort = new AbortController();
    const fetch = withOpenCodeGoEnvelopeInspection(() => Promise.resolve(new Response(upstream.body, { status: 400 })));
    const response = await fetch(URL, { method: "POST", body: "{}", signal: abort.signal });
    const reader = response.body!.getReader();
    upstream.push("partial");
    await within(reader.read(), 200);
    const pending = reader.read();
    await settle();
    const reason = new Error("consumer gone");
    let cancel: Promise<void> | undefined;
    try {
      if (mode === "abort") {
        abort.abort(reason);
        await expect(within(pending, 200)).rejects.toBe(reason);
      } else {
        cancel = reader.cancel(reason);
        expect((await within(pending, 200)).done).toBe(true);
      }
      await settle();
      expect(upstream.state).toEqual({ cancelled: true, reason });
      expect(upstream.body.locked).toBe(false);
    } finally {
      finishCancel();
      await cancel;
    }
  });

  it("releases the upstream reader lock after an upstream error during a pending read", async () => {
    const upstream = controlledBody();
    const fetch = withOpenCodeGoEnvelopeInspection(() => Promise.resolve(new Response(upstream.body, { status: 400 })));
    const response = await within(fetch(URL, { method: "POST", body: "{}" }), 200);
    const pending = response.body!.getReader().read();
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    const reason = new Error("socket reset");
    upstream.error(reason);
    await expect(within(pending, 200)).rejects.toBe(reason);
    await settle();
    expect(upstream.body.locked).toBe(false);
  });

  it("errors an idle consumer's body and releases the request signal when the upstream errors without demand", async () => {
    const upstream = controlledBody();
    const abort = new AbortController();
    const { added, removed } = trackListeners(abort.signal);
    const fetch = withOpenCodeGoEnvelopeInspection(() => Promise.resolve(new Response(upstream.body, { status: 400 })));
    const response = await within(fetch(URL, { method: "POST", body: "{}", signal: abort.signal }), 200);
    const reader = response.body!.getReader();
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    const reason = new Error("socket reset");
    upstream.error(reason);
    await expect(within(reader.closed, 200)).rejects.toBe(reason);
    await expect(within(reader.read(), 200)).rejects.toBe(reason);
    await settle();
    expect(added).toHaveLength(1);
    expect(removed).toEqual(added);
    expect(upstream.body.locked).toBe(false);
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
