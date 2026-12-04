export interface SseEvent {
  event?: string;
  data: string;
}

export async function* parseSse(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncIterable<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");

  let lineBuffer = "";
  let pendingCr = false;
  let eventName: string | undefined;
  let dataLines: string[] = [];
  let streamDone = false;

  const isAborted = (): boolean => signal?.aborted === true;

  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined);
  };

  if (signal !== undefined) {
    if (isAborted()) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  function flushEvent(): SseEvent | undefined {
    if (dataLines.length === 0) {
      eventName = undefined;
      return undefined;
    }

    const data = dataLines.join("\n");
    const event: SseEvent =
      eventName !== undefined && eventName.length > 0 ? { event: eventName, data } : { data };
    dataLines = [];
    eventName = undefined;
    return event;
  }

  function processLine(line: string): SseEvent | undefined {
    if (line.length === 0) {
      return flushEvent();
    }

    if (line.startsWith(":")) {
      return undefined;
    }

    const colonIndex = line.indexOf(":");
    const field = colonIndex === -1 ? line : line.slice(0, colonIndex);
    let value = colonIndex === -1 ? "" : line.slice(colonIndex + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }

    if (field === "data") {
      dataLines.push(value);
    } else if (field === "event") {
      eventName = value;
    }

    return undefined;
  }

  function consumeText(text: string): SseEvent[] {
    const events: SseEvent[] = [];
    let segmentStart = 0;

    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);

      if (pendingCr) {
        pendingCr = false;
        if (code === 10) {
          segmentStart = i + 1;
          continue;
        }
      }

      if (code === 10 || code === 13) {
        const line = lineBuffer + text.slice(segmentStart, i);
        lineBuffer = "";
        segmentStart = i + 1;
        if (code === 13) {
          pendingCr = true;
        }
        const dispatched = processLine(line);
        if (dispatched !== undefined) {
          events.push(dispatched);
        }
      }
    }

    if (segmentStart < text.length) {
      lineBuffer += text.slice(segmentStart);
    }

    return events;
  }

  try {
    if (isAborted()) {
      return;
    }

    while (true) {
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await reader.read();
      } catch (error) {
        if (isAborted()) {
          return;
        }
        throw error;
      }

      if (isAborted()) {
        return;
      }

      if (result.done) {
        streamDone = true;
        break;
      }

      const decoded = decoder.decode(result.value, { stream: true });
      const events = consumeText(decoded);
      for (const event of events) {
        yield event;
        if (isAborted()) {
          return;
        }
      }
    }

    const tail = decoder.decode();
    if (tail.length > 0) {
      const events = consumeText(tail);
      for (const event of events) {
        yield event;
        if (isAborted()) {
          return;
        }
      }
    }

    if (lineBuffer.length > 0) {
      const remaining = lineBuffer;
      lineBuffer = "";
      const dispatched = processLine(remaining);
      if (dispatched !== undefined) {
        yield dispatched;
        if (isAborted()) {
          return;
        }
      }
    }

    const finalEvent = flushEvent();
    if (finalEvent !== undefined) {
      yield finalEvent;
    }
  } finally {
    if (signal !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }

    if (!streamDone) {
      try {
        await reader.cancel();
      } catch {
        // Ignore cancellation errors during cleanup.
      }
    }

    reader.releaseLock();
  }
}
