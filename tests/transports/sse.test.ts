import { describe, expect, it } from "vitest";

import { parseSse } from "../../src/transports/sse.js";
import type { SseEvent } from "../../src/transports/sse.js";

const encoder = new TextEncoder();

const SAMPLE_EVENT = 'event: content_block_delta\r\ndata: {"text":"héllo"}\r\n\r\n';
const SAMPLE_PARSED: SseEvent = {
  event: "content_block_delta",
  data: '{"text":"héllo"}',
};

function streamOfChunks(
  chunks: readonly Uint8Array[],
  onCancel?: () => void,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
    ...(onCancel !== undefined ? { cancel: onCancel } : {}),
  });
}

function streamOfText(text: string): ReadableStream<Uint8Array> {
  return streamOfChunks([encoder.encode(text)]);
}

async function collect(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): Promise<SseEvent[]> {
  const events: SseEvent[] = [];
  for await (const event of parseSse(body, signal)) {
    events.push(event);
  }
  return events;
}

describe("parseSse framing", () => {
  it("parses an event split at every possible byte boundary", async () => {
    const bytes = encoder.encode(SAMPLE_EVENT);

    for (let split = 0; split <= bytes.length; split += 1) {
      const events = await collect(
        streamOfChunks([bytes.slice(0, split), bytes.slice(split)]),
      );

      expect(events, `split at byte ${split}`).toEqual([SAMPLE_PARSED]);
    }
  });

  it("parses an event fed one byte at a time, including a split multibyte character", async () => {
    const bytes = encoder.encode(SAMPLE_EVENT);
    const chunks = Array.from(bytes, (byte) => Uint8Array.of(byte));

    const events = await collect(streamOfChunks(chunks));

    expect(events).toEqual([SAMPLE_PARSED]);
  });

  it.each([
    { label: "LF", separator: "\n\n", newline: "\n" },
    { label: "CRLF", separator: "\r\n\r\n", newline: "\r\n" },
  ])("dispatches events separated by $label", async ({ newline }) => {
    const wire = [
      "event: first",
      "data: one",
      "",
      "event: second",
      "data: two",
      "",
    ].join(newline);

    const events = await collect(streamOfText(wire));

    expect(events).toEqual([
      { event: "first", data: "one" },
      { event: "second", data: "two" },
    ]);
  });

  it("dispatches multiple events found in a single chunk", async () => {
    const events = await collect(
      streamOfText("data: one\n\ndata: two\n\ndata: three\n\n"),
    );

    expect(events).toEqual([{ data: "one" }, { data: "two" }, { data: "three" }]);
  });

  it("joins multi-line data fields with a newline and strips one leading space", async () => {
    const events = await collect(
      streamOfText("data: first\ndata:second\ndata:  spaced\n\n"),
    );

    expect(events).toEqual([{ data: "first\nsecond\n spaced" }]);
  });

  it("ignores comment lines without ending the event", async () => {
    const events = await collect(
      streamOfText(
        ": keep-alive\n\n: another comment\n\ndata: one\n: between\ndata: two\n\n",
      ),
    );

    expect(events).toEqual([{ data: "one\ntwo" }]);
  });

  it("reports event names and resets them after each dispatch", async () => {
    const events = await collect(
      streamOfText("event: ping\ndata: 1\n\ndata: 2\n\nevent: done\ndata: 3\n\n"),
    );

    expect(events).toEqual([
      { event: "ping", data: "1" },
      { data: "2" },
      { event: "done", data: "3" },
    ]);
  });

  it("handles lone CR line endings including across chunk boundaries", async () => {
    const events = await collect(
      streamOfChunks([
        encoder.encode("event: first\rdata: one\r"),
        encoder.encode("\rdata: two\r\r"),
      ]),
    );

    expect(events).toEqual([
      { event: "first", data: "one" },
      { data: "two" },
    ]);
  });
});

describe("parseSse end of stream", () => {
  it("dispatches a complete final event at EOF without a trailing blank line", async () => {
    const events = await collect(streamOfText("data: tail"));

    expect(events).toEqual([{ data: "tail" }]);
  });

  it("dispatches a named final event when the stream ends after a line break", async () => {
    const events = await collect(streamOfText("event: done\r\ndata: tail\r\n"));

    expect(events).toEqual([{ event: "done", data: "tail" }]);
  });

  it("does not dispatch an event when EOF arrives with no accumulated data", async () => {
    expect(await collect(streamOfText(": keep-alive"))).toEqual([]);
    expect(await collect(streamOfText("event: ping"))).toEqual([]);
  });
});

describe("parseSse cancellation", () => {
  it("cancels and releases the underlying reader when iteration breaks early", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("data: one\n\ndata: two\n\n"));
      },
      cancel() {
        cancelled = true;
      },
    });

    const received: SseEvent[] = [];
    for await (const event of parseSse(body)) {
      received.push(event);
      break;
    }

    expect(received).toEqual([{ data: "one" }]);
    expect(cancelled).toBe(true);
    expect(() => body.getReader()).not.toThrow();
  });

  it("stops iteration cleanly when the abort signal fires mid-stream", async () => {
    const controller = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(encoder.encode("data: one\n\n"));
      },
    });

    const received: SseEvent[] = [];
    for await (const event of parseSse(body, controller.signal)) {
      received.push(event);
      controller.abort();
    }

    expect(received).toEqual([{ data: "one" }]);
  });

  it("returns immediately with zero events when given an already-aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    const body = streamOfText("data: ignored\n\n");

    const received = await collect(body, controller.signal);
    expect(received).toEqual([]);
  });

  it("propagates stream read errors when not aborted and suppresses read errors after abort", async () => {
    const readBoom = new Error("stream read failure");
    const failingStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(readBoom);
      },
    });
    await expect(collect(failingStream)).rejects.toThrow("stream read failure");

    const abortController = new AbortController();
    const abortingStream = new ReadableStream<Uint8Array>({
      pull(streamController) {
        abortController.abort();
        streamController.error(new Error("aborted read"));
      },
    });
    expect(await collect(abortingStream, abortController.signal)).toEqual([]);
  });
});
