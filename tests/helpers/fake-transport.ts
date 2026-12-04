import type {
  Completion,
  FinishReason,
  ModelDefinition,
  Route,
  StreamEvent,
  ToolCall,
  Transport,
  TransportRequest,
  Usage,
} from "../../src/types.js";

export interface FakeCompletionResult {
  readonly text?: string;
  readonly reasoning?: string;
  readonly toolCalls?: readonly ToolCall[];
  readonly finishReason?: FinishReason;
  readonly usage?: Usage;
}

export type FakeCompletionStep =
  | FakeCompletionResult
  | { readonly error: unknown }
  | { readonly type: "wait-for-abort" };

export type FakeStreamStep =
  | { readonly type: "start" }
  | { readonly type: "text-delta"; readonly text: string }
  | { readonly type: "reasoning-delta"; readonly text: string }
  | { readonly type: "reasoning-activity"; readonly active: boolean }
  | {
      readonly type: "tool-call-delta";
      readonly index: number;
      readonly id?: string;
      readonly name?: string;
      readonly argumentsDelta?: string;
    }
  | { readonly type: "tool-call"; readonly toolCall: ToolCall }
  | { readonly type: "finish"; readonly reason?: FinishReason; readonly usage?: Usage }
  | { readonly type: "throw"; readonly error: unknown };

export type FakeStreamScript = readonly FakeStreamStep[] | { readonly error: unknown };

export type FakeListingStep = readonly ModelDefinition[] | { readonly error: unknown };

export type FakeProbeStep = "ready" | "unreachable" | "unknown" | { readonly error: unknown };

export interface FakeTransportOptions {
  readonly completions?: readonly FakeCompletionStep[];
  readonly streamScripts?: readonly FakeStreamScript[];
  readonly listings?: readonly FakeListingStep[];
  readonly probes?: readonly FakeProbeStep[];
  readonly supportsListModels?: boolean;
  readonly supportsProbe?: boolean;
}

export interface FakeStreamSession {
  readonly request: TransportRequest;
  closed: boolean;
  events: number;
}

export interface FakeTransport extends Transport {
  readonly requests: TransportRequest[];
  readonly completionRequests: TransportRequest[];
  readonly streamRequests: TransportRequest[];
  readonly listingRequests: { readonly signal: AbortSignal }[];
  readonly probeRequests: { readonly signal: AbortSignal }[];
  readonly streams: FakeStreamSession[];
}

function completionFrom(result: FakeCompletionResult, route: Route): Completion {
  return {
    route,
    text: result.text ?? "",
    ...(result.reasoning !== undefined ? { reasoning: result.reasoning } : {}),
    toolCalls: result.toolCalls ?? [],
    finishReason: result.finishReason ?? "stop",
    ...(result.usage !== undefined ? { usage: result.usage } : {}),
  };
}

function waitForAbort(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    const abort = (): void => {
      reject(new DOMException("The operation was aborted.", "AbortError"));
    };
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

function streamEventFrom(
  step: Exclude<FakeStreamStep, { readonly type: "throw" }>,
  route: Route,
): StreamEvent {
  if (step.type === "start") {
    return { type: "start", route };
  }

  if (step.type === "finish") {
    return {
      type: "finish",
      route,
      reason: step.reason ?? "stop",
      ...(step.usage !== undefined ? { usage: step.usage } : {}),
    };
  }

  return step;
}

function isStepList(script: FakeStreamScript): script is readonly FakeStreamStep[] {
  return Array.isArray(script);
}

function isModelList(step: FakeListingStep): step is readonly ModelDefinition[] {
  return Array.isArray(step);
}

export function fakeTransport(options: FakeTransportOptions = {}): FakeTransport {
  const completions = [...(options.completions ?? [])];
  const streamScripts = [...(options.streamScripts ?? [])];
  const listings = [...(options.listings ?? [])];
  const probes = [...(options.probes ?? [])];

  const requests: TransportRequest[] = [];
  const completionRequests: TransportRequest[] = [];
  const streamRequests: TransportRequest[] = [];
  const listingRequests: { readonly signal: AbortSignal }[] = [];
  const probeRequests: { readonly signal: AbortSignal }[] = [];
  const streams: FakeStreamSession[] = [];

  const complete = async (request: TransportRequest): Promise<Completion> => {
    requests.push(request);
    completionRequests.push(request);

    const step = completions.shift();
    if (step === undefined) {
      throw new Error(
        `fake transport received an unexpected completion request for ${request.route.provider}/${request.route.model}`,
      );
    }

    if ("type" in step) {
      await waitForAbort(request.signal);
      throw new Error("fake transport abort wait resolved unexpectedly");
    }

    if ("error" in step) {
      throw step.error;
    }

    return completionFrom(step, request.route);
  };

  async function* stream(request: TransportRequest): AsyncGenerator<StreamEvent> {
    requests.push(request);
    streamRequests.push(request);

    const session: FakeStreamSession = { request, closed: false, events: 0 };
    streams.push(session);

    try {
      const script = streamScripts.shift();
      if (script === undefined) {
        throw new Error(
          `fake transport received an unexpected stream request for ${request.route.provider}/${request.route.model}`,
        );
      }

      if (!isStepList(script)) {
        throw script.error;
      }

      for (const step of script) {
        if (step.type === "throw") {
          throw step.error;
        }
        session.events += 1;
        yield streamEventFrom(step, request.route);
      }
    } finally {
      session.closed = true;
    }
  }

  const supportsListModels = options.supportsListModels === true || listings.length > 0;
  const supportsProbe = options.supportsProbe === true || probes.length > 0;

  const listModels = async (
    listOptions: { signal: AbortSignal },
  ): Promise<readonly ModelDefinition[]> => {
    listingRequests.push(listOptions);

    const step = listings.shift();
    if (step === undefined) {
      throw new Error("fake transport received an unexpected listModels request");
    }

    if (isModelList(step)) {
      return step;
    }

    throw step.error;
  };

  const probe = async (probeOptions: { signal: AbortSignal }): Promise<"ready" | "unreachable" | "unknown"> => {
    probeRequests.push(probeOptions);

    const step = probes.shift();
    if (step === undefined) {
      throw new Error("fake transport received an unexpected probe request");
    }

    if (typeof step === "string") {
      return step;
    }

    throw step.error;
  };

  return {
    requests,
    completionRequests,
    streamRequests,
    listingRequests,
    probeRequests,
    streams,
    complete,
    stream,
    ...(supportsListModels ? { listModels } : {}),
    ...(supportsProbe ? { probe } : {}),
  };
}
