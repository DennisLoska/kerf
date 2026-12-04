import { isOpenCodeGoMissingSession } from "./http-errors.js";

/**
 * The OpenAI SDK keeps only `body.error` when an error body (HTTP or SSE event)
 * carries one, discarding outer fields. OpenCode Go may place its exact
 * `MissingSessionID` identifier beside nested error details, so the OpenAI Chat
 * transport inspects the parsed envelope at its own fetch boundary and marks the
 * Response it hands to the SDK. The SDK passes that same `response.headers` object
 * to every `APIError` it builds for the response, which lets the transport recover
 * the exact identifier without retaining or exposing any body content.
 */
const missingSessionEnvelopes = new WeakSet<Headers>();

/** True only for an error built from a Go response whose envelope carried the exact identifier. */
export function hasOpenCodeGoMissingSessionEnvelope(headers: unknown): boolean {
  return headers instanceof Headers && missingSessionEnvelopes.has(headers);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Accumulates an HTTP 400 body only as the SDK itself reads it, then checks the
 * whole envelope once at its end, before the SDK's own read resolves.
 */
function createHttpScanner(onMissingSession: () => void): {
  push(chunk: Uint8Array): void;
  end(): void;
} {
  const decoder = new TextDecoder("utf-8");
  let text = "";
  return {
    push(chunk) {
      text += decoder.decode(chunk, { stream: true });
    },
    end() {
      text += decoder.decode();
      if (isOpenCodeGoMissingSession(parseJson(text))) onMissingSession();
    },
  };
}

/**
 * Incremental SSE scanner mirroring the SDK's legacy stream rules: it inspects
 * only the first event the SDK would throw on (`event: error`, or a data payload
 * with a truthy `error`) and stops scanning after it, `[DONE]`, or malformed JSON.
 */
function createSseScanner(onMissingSession: () => void): {
  push(chunk: Uint8Array): void;
  end(): void;
} {
  // The SDK decodes each SSE line independently, stripping one leading BOM.
  // Preserve BOMs during incremental decoding and normalize them per line.
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  let buffer = "";
  let pendingCr = false;
  let eventName: string | undefined;
  let dataLines: string[] = [];
  let done = false;

  function dispatch(): void {
    if (dataLines.length === 0) {
      eventName = undefined;
      return;
    }
    const data = dataLines.join("\n");
    const name = eventName;
    const isErrorEvent = name === "error";
    eventName = undefined;
    dataLines = [];
    if (data === "[DONE]") {
      done = true;
      return;
    }
    // Same order as the SDK: parse every payload first (escaped property names
    // only decode here, so no text prefilter), stop where malformed JSON throws.
    const parsed = parseJson(data);
    if (parsed === undefined) {
      done = true;
      return;
    }
    // The SDK yields named `thread.*` events without checking them for errors.
    if (name?.startsWith("thread.") === true) {
      return;
    }
    const sdkThrows =
      isErrorEvent ||
      (typeof parsed === "object" && parsed !== null && Boolean((parsed as { error?: unknown }).error));
    if (!sdkThrows) {
      return;
    }
    done = true;
    if (isOpenCodeGoMissingSession(parsed)) {
      onMissingSession();
    }
  }

  function line(text: string): void {
    if (text.startsWith("\uFEFF")) text = text.slice(1);
    if (text === "") {
      dispatch();
      return;
    }
    if (text.startsWith(":")) {
      return;
    }
    const colon = text.indexOf(":");
    const field = colon === -1 ? text : text.slice(0, colon);
    let value = colon === -1 ? "" : text.slice(colon + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    if (field === "event") {
      eventName = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
  }

  function consume(text: string): void {
    for (const char of text) {
      if (done) return;
      if (pendingCr) {
        pendingCr = false;
        if (char === "\n") continue;
      }
      if (char === "\r" || char === "\n") {
        pendingCr = char === "\r";
        line(buffer);
        buffer = "";
      } else {
        buffer += char;
      }
    }
  }

  return {
    push(chunk) {
      if (!done) consume(decoder.decode(chunk, { stream: true }));
    },
    end() {
      if (done) return;
      consume(decoder.decode());
      if (!done && buffer !== "") line(buffer);
      if (!done) dispatch();
    },
  };
}

/**
 * Returns a Response whose body passes the upstream bytes through untouched
 * while `scanner` sees each chunk before the consumer does. Consumer cancels and
 * the request signal both reach the upstream reader, like a native fetch body,
 * even when a custom base fetch ignores the signal.
 */
function inspectBody(
  response: Response,
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | null | undefined,
  createScanner: (onMissingSession: () => void) => { push(chunk: Uint8Array): void; end(): void },
): Response {
  // Piping starts asynchronously, but record a match that might precede the
  // wrapped Response so no ordering assumption is needed.
  const state: { headers: Headers | undefined; matched: boolean } = { headers: undefined, matched: false };
  const scanner = createScanner(() => {
    state.matched = true;
    if (state.headers !== undefined) missingSessionEnvelopes.add(state.headers);
  });
  // A pull-based passthrough rather than `pipeThrough(..., { signal })`: Bun
  // (1.3.9) ignores a pipe signal that aborts after the pipe loop has started,
  // leaving both the consumer's read and the upstream reader hanging. Owning the
  // abort listener keeps the same semantics in every runtime: the consumer's
  // read rejects with the signal's reason and the upstream reader is cancelled
  // with it. Reading only on demand keeps backpressure with the consumer, while
  // `reader.closed` surfaces an upstream error even when nothing is pulling.
  // Every terminal path releases the upstream lock once no read is pending.
  const reader = body.getReader();
  let finished = false;
  let pendingRead: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;
  let onAbort: (() => void) | undefined;
  const detach = (): void => {
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
    onAbort = undefined;
  };
  const release = (): void => {
    try {
      reader.releaseLock();
    } catch {
      // Already released, or a runtime that refuses while a read is pending.
    }
  };
  const cancelUpstream = (reason: unknown): Promise<void> => {
    const reading = pendingRead;
    const cancellation = reader.cancel(reason);
    // Cancellation closes the stream and settles its pending read separately
    // from the source's asynchronous cleanup, which may never resolve.
    if (reading === undefined) release();
    else void reading.then(release, release);
    return cancellation;
  };
  const fail = (controller: ReadableStreamDefaultController<Uint8Array>, reason: unknown): void => {
    if (finished) return;
    finished = true;
    detach();
    controller.error(reason);
    void cancelUpstream(reason).catch(() => undefined);
  };
  const piped = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        reader.closed.catch((error: unknown) => fail(controller, error));
        if (!signal) return;
        if (signal.aborted) {
          fail(controller, signal.reason);
          return;
        }
        onAbort = () => fail(controller, signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      },
      async pull(controller) {
        let result: ReadableStreamReadResult<Uint8Array>;
        try {
          pendingRead = reader.read();
          result = await pendingRead;
        } catch (error) {
          fail(controller, error);
          return;
        } finally {
          pendingRead = undefined;
        }
        if (finished) return;
        try {
          // The scanner runs before each chunk is enqueued (and at the end,
          // before the body closes), so the mark exists before the SDK can
          // parse and throw.
          if (result.done) {
            scanner.end();
            finished = true;
            detach();
            controller.close();
            release();
            return;
          }
          scanner.push(result.value);
          controller.enqueue(result.value);
        } catch (error) {
          fail(controller, error);
        }
      },
      cancel(reason) {
        finished = true;
        detach();
        return cancelUpstream(reason);
      },
    },
    { highWaterMark: 0 },
  );
  const wrapped = new Response(piped, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  state.headers = wrapped.headers;
  if (state.matched) missingSessionEnvelopes.add(wrapped.headers);
  return wrapped;
}

/**
 * The SDK parses a success body as SSE exactly when its serialized JSON request
 * carries a top-level `stream: true`, regardless of the response content-type.
 */
function requestsStream(init: RequestInit | undefined): boolean {
  const body = typeof init?.body === "string" ? parseJson(init.body) : undefined;
  return typeof body === "object" && body !== null && (body as { stream?: unknown }).stream === true;
}

/**
 * Wraps the fetch used by an OpenAI Chat transport whose actual provider kind is
 * `opencode-go`. HTTP 400 bodies and success bodies of stream requests are
 * inspected, as the SDK consumes them, for the exact structured identifier only;
 * nothing is logged, retained or rewritten.
 */
export function withOpenCodeGoEnvelopeInspection(
  baseFetch: typeof globalThis.fetch | undefined,
): typeof globalThis.fetch {
  return async (input, init) => {
    const response = await (baseFetch ?? globalThis.fetch)(input, init);
    if (response.body === null) {
      return response;
    }
    if (response.status === 400) {
      return inspectBody(response, response.body, init?.signal, createHttpScanner);
    }
    if (response.ok && requestsStream(init)) {
      return inspectBody(response, response.body, init?.signal, createSseScanner);
    }
    return response;
  };
}
