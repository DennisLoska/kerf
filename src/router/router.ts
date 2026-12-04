import { randomUUID } from "node:crypto";

import { matchesModel, mergeHeaders, normalizeConfig } from "../config.js";
import type { NormalizedRouterConfig, NormalizedProviderConfig } from "../config.js";
import { memoryCooldownStore } from "../cooldowns/memory.js";
import {
  isNonResponseFormatCapabilityError,
  KerfError,
  markNonResponseFormatCapabilityError,
  ModelNotAllowedError,
  RoutesExhaustedError,
} from "../errors.js";
import { createRuntimeProvider } from "../providers/index.js";
import type { RuntimeProvider } from "../providers/index.js";
import { buildCatalog } from "../catalog.js";
import { buildStatus } from "../status.js";
import { completeStructured } from "../structured/structured.js";
import type { StructuredCapabilityMemo } from "../structured/structured.js";
import type {
  AttemptFailure, Completion, CompletionRequest, Cooldown, CooldownStore, ErrorCode, FallbackEvent,
  RequestOptions, Route, Router, RouterConfig, RouterEvent, RouterHooks, StreamEvent, Transport, TransportRequest,
} from "../types.js";
import { cancellable, checkDeadline, createAttemptDeadline, requestDeadline } from "./deadline.js";
import type { Deadline } from "./deadline.js";
import { selectRoutes } from "./selection.js";

type SkipReason = "unconfigured" | "cooldown";
type TransitionReason = ErrorCode | SkipReason;

class CooldownSkip {}

function safeRoute(route: Route): Route {
  return new KerfError("internal", { route }).route!;
}

function safeCooldown(cooldown: Cooldown): Cooldown {
  return { key: safeRoute({ provider: cooldown.key, model: "" }).provider,
    provider: safeRoute({ provider: cooldown.provider, model: "" }).provider,
    until: cooldown.until, reason: cooldown.reason };
}

function notify<T>(
  hooks: RouterHooks | undefined,
  invoke: (target: RouterHooks, event: T) => unknown,
  event: T,
): void {
  if (!hooks) return;
  try {
    Promise.resolve(invoke(hooks, structuredClone(event))).catch(() => {});
  } catch {
    // Observability must not interfere with routing.
  }
}

function cooldownReason(code: ErrorCode): code is Cooldown["reason"] {
  return code === "rate_limited" || code === "provider_unavailable" || code === "timeout";
}

function active(entry: Cooldown | undefined): entry is Cooldown {
  return entry !== undefined && Number.isFinite(entry.until) && entry.until > Date.now();
}

function longer(a: Cooldown | undefined, b: Cooldown | undefined): Cooldown | undefined {
  if (!active(a)) return active(b) ? b : undefined;
  return active(b) && b.until > a.until ? b : a;
}

function protectedStore(external: CooldownStore, emit: (event: RouterEvent) => void): CooldownStore {
  const local = memoryCooldownStore();
  return {
    async get(key) {
      let stored: Cooldown | undefined;
      try { stored = await external.get(key); } catch { emit({ type: "cooldown-store-error", operation: "get" }); }
      return longer(await local.get(key), stored);
    },
    async set(entry) {
      await local.set(entry);
      try { await external.set(entry); } catch { emit({ type: "cooldown-store-error", operation: "set" }); }
    },
    async list() {
      const entries = new Map<string, Cooldown>();
      try {
        for (const entry of await external.list()) {
          if (active(entry)) entries.set(entry.key, longer(entries.get(entry.key), entry)!);
        }
      } catch { emit({ type: "cooldown-store-error", operation: "list" }); }
      for (const entry of await local.list()) entries.set(entry.key, longer(entries.get(entry.key), entry)!);
      return [...entries.values()];
    },
  };
}

interface Candidate {
  route: Route;
  provider: NormalizedProviderConfig;
  runtime: RuntimeProvider;
  key: string;
}

interface Attempt {
  transport: Transport;
  request: TransportRequest;
}

class RequestRun {
  readonly deadline: Deadline;
  private readonly selection: ReturnType<typeof selectRoutes>;
  private readonly attempts: AttemptFailure[] = [];
  private count = 0;
  private reason: TransitionReason = "unconfigured";

  constructor(
    private readonly config: NormalizedRouterConfig,
    private readonly runtimes: ReadonlyMap<string, RuntimeProvider>,
    private readonly cooldowns: CooldownStore,
    private readonly options: RequestOptions,
    private readonly emit: (event: RouterEvent) => void,
    private readonly fallback: (event: FallbackEvent) => void,
  ) {
    this.selection = selectRoutes(config, options);
    this.deadline = requestDeadline(options.timeoutMs ?? config.timeoutMs, options.signal);
  }

  dispose(): void { this.deadline.dispose(); }

  private check(route?: Route): void { checkDeadline(this.deadline, this.options.signal, route); }

  private async bounded<T>(operation: () => Promise<T>): Promise<T> {
    try {
      const result = await cancellable(operation, this.deadline.signal);
      this.check();
      return result;
    } catch (error) {
      this.check();
      throw error;
    }
  }

  private skip(route: Route, reason: SkipReason): void {
    this.reason = reason;
    this.attempts.push({ route, outcome: "skipped", reason });
    this.emit({ type: "route-skipped", route: safeRoute(route), reason });
  }

  async *candidates(): AsyncGenerator<Candidate> {
    let previous: Route | undefined;
    for (const route of this.selection.routes) {
      this.check(route);
      if (this.count >= this.config.policy.maxAttempts) break;
      const provider = this.config.providers.find(entry => entry.id === route.provider)!;
      if (!matchesModel(route.model, provider.allow)) throw new ModelNotAllowedError(route);
      if (previous) this.fallback({ from: safeRoute(previous), to: safeRoute(route), reason: this.reason });
      previous = route;
      const runtime = this.runtimes.get(route.provider)!;
      if (!await this.bounded(() => runtime.isConfigured())) {
        this.skip(route, "unconfigured");
        if (this.selection.pinned) throw new KerfError("auth", { route });
        continue;
      }
      const key = provider.quotaScope?.(route) ?? route.provider;
      if (await this.bounded(() => this.cooldowns.get(key))) {
        this.skip(route, "cooldown");
        continue;
      }
      yield { route, provider, runtime, key };
    }
    throw new RoutesExhaustedError(this.attempts);
  }

  async failure(candidate: Candidate, error: unknown, deadline: Deadline): Promise<KerfError> {
    const { route, key } = candidate;
    const normalized = this.options.signal?.aborted
      ? new KerfError("aborted", { route })
      : deadline.remainingMs() <= 0 || this.deadline.remainingMs() <= 0
        ? new KerfError("timeout", { route })
        : error instanceof KerfError
          ? new KerfError(error.code, { route, status: error.status, retryAfterMs: error.retryAfterMs })
          : new KerfError("internal", { route });
    if (normalized.code === "unsupported_capability" && isNonResponseFormatCapabilityError(error)) {
      markNonResponseFormatCapabilityError(normalized);
    }
    this.reason = normalized.code;
    this.attempts.push({ route, outcome: "failed", code: normalized.code });
    this.emit({ type: "attempt-failed", route: safeRoute(route), code: normalized.code });
    if (cooldownReason(normalized.code) && this.config.policy.cooldownOn.includes(normalized.code) && this.deadline.remainingMs() > 0) {
      const hint = normalized.retryAfterMs;
      const duration = Math.min(hint !== undefined && Number.isFinite(hint) && hint >= 0 ? hint : this.config.policy.defaultCooldownMs,
        this.config.policy.maxCooldownMs);
      if (duration > 0) {
        const cooldown: Cooldown = { key, provider: route.provider, until: Date.now() + duration, reason: normalized.code };
        await this.bounded(() => this.cooldowns.set(cooldown));
        this.emit({ type: "cooldown-set", cooldown: safeCooldown(cooldown) });
      }
    }
    this.check(route);
    return normalized;
  }

  canFallback(error: unknown, route?: Route): boolean {
    this.check(route);
    if (!(error instanceof KerfError) || error.code === "aborted" || error.code === "model_not_allowed" ||
      error.code === "routes_exhausted" || error.code === "invalid_output" ||
      !this.config.policy.fallbackOn.includes(error.code)) return false;
    this.reason = error.code;
    return true;
  }

  async retry(candidate: Candidate, error: KerfError, retries: number): Promise<boolean> {
    const policy = this.config.policy;
    if (retries >= policy.retry.maxRetries || this.count >= policy.maxAttempts || !cooldownReason(error.code)) return false;
    if (await this.bounded(() => this.cooldowns.get(candidate.key))) return false;
    const delay = Math.min(policy.retry.baseDelayMs * 2 ** retries, policy.retry.maxDelayMs, this.deadline.remainingMs());
    if (delay > 0) {
      const signal = this.deadline.signal;
      await this.bounded(() => new Promise<void>(resolve => {
        const done = (): void => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, delay);
        signal.addEventListener("abort", done, { once: true });
      }));
    }
    this.check(candidate.route);
    return !await this.bounded(() => this.cooldowns.get(candidate.key));
  }

  async recheckCooldown(candidate: Candidate): Promise<void> {
    this.check(candidate.route);
    if (this.count >= this.config.policy.maxAttempts) throw new RoutesExhaustedError(this.attempts);
    if (await this.bounded(() => this.cooldowns.get(candidate.key))) {
      this.skip(candidate.route, "cooldown");
      throw new CooldownSkip();
    }
  }

  start(candidate: Candidate): Deadline {
    this.check(candidate.route);
    if (this.count >= this.config.policy.maxAttempts) throw new RoutesExhaustedError(this.attempts);
    const deadline = createAttemptDeadline(this.deadline, candidate.provider.timeoutMs);
    this.emit({ type: "attempt-start", route: safeRoute(candidate.route), attempt: ++this.count });
    return deadline;
  }

  async prepare(candidate: Candidate, request: CompletionRequest, signal: AbortSignal): Promise<Attempt> {
    const { route, provider, runtime } = candidate;
    const transport = await cancellable(() => runtime.transportFor(route, provider.kind === "opencode-go" ? { session: request.session } : undefined), signal);
    const headers = mergeHeaders(this.config.headers, provider.headers, request.headers);
    // The transport owns authentication, and only OpenCode Go owns a session.
    const { session, ...rest } = request;
    const scopedRequest = { ...rest, ...(provider.kind === "opencode-go" && session !== undefined ? { session } : {}), headers };
    return { transport, request: { route, request: scopedRequest, signal, headers } };
  }

  async complete(candidate: Candidate, request: CompletionRequest): Promise<Completion> {
    for (let retries = 0; ; retries++) {
      const deadline = this.start(candidate);
      let failure: KerfError;
      try {
        const { transport, request: prepared } = await this.prepare(candidate, request, deadline.signal);
        const completion = await cancellable(() => transport.complete(prepared), deadline.signal);
        checkDeadline(deadline, this.options.signal, candidate.route);
        return { ...completion, route: candidate.route };
      } catch (error) {
        failure = await this.failure(candidate, error, deadline);
      } finally {
        deadline.dispose();
      }
      if (!await this.retry(candidate, failure, retries)) throw failure;
    }
  }

  async *stream(candidate: Candidate, request: CompletionRequest): AsyncGenerator<StreamEvent> {
    for (let retries = 0; ; retries++) {
      const deadline = this.start(candidate);
      const controller = new AbortController();
      const signal = AbortSignal.any([deadline.signal, controller.signal]);
      let iterator: AsyncIterator<StreamEvent> | undefined;
      let committed = false;
      let failure: KerfError;
      let finished = false;
      let drained = false;
      try {
        const prepared = await this.prepare(candidate, request, signal);
        iterator = prepared.transport.stream(prepared.request)[Symbol.asyncIterator]();
        while (true) {
          const next = await cancellable(() => iterator!.next(), signal);
          checkDeadline(deadline, this.options.signal, candidate.route);
          if (next.done) { drained = true; finished = true; return; }
          committed = true;
          if (next.value.type === "finish") {
            finished = true;
            deadline.dispose();
            this.dispose();
            yield next.value;
            return;
          }
          yield next.value;
        }
      } catch (error) {
        failure = await this.failure(candidate, error, deadline);
        if (committed) throw failure;
      } finally {
        if (!finished) {
          controller.abort();
        }
        if (!drained) {
          // A non-cooperative iterator may never settle return(); do not wait indefinitely.
          try { Promise.resolve(iterator?.return?.()).catch(() => {}); } catch { /* cleanup */ }
        }
        deadline.dispose();
      }
      if (!await this.retry(candidate, failure, retries)) throw failure;
    }
  }
}

export function createRouter(input: RouterConfig): Router {
  const config = normalizeConfig(input);
  // One opaque OpenCode Go default session for this Router's lifetime, shared by
  // every Go registration; never regenerated on retry, fallback, error or call.
  const goDefaults = config.providers.some(provider => provider.kind === "opencode-go")
    ? { defaultSession: randomUUID() }
    : undefined;
  const providers = config.providers.map(provider => createRuntimeProvider({
    ...provider,
    headers: mergeHeaders(config.headers, provider.headers),
  }, provider.kind === "opencode-go" ? goDefaults : undefined));
  const runtimes = new Map(providers.map(provider => [provider.id, provider]));
  const hooks = config.hooks;
  const emit = (event: RouterEvent): void => notify(hooks, (target, payload) => target.onEvent?.(payload), event);
  const fallback = (event: FallbackEvent): void => {
    notify(hooks, (target, payload) => target.onFallback?.(payload), event);
    emit({ type: "fallback", event });
  };
  const cooldowns = protectedStore(config.cooldowns ?? memoryCooldownStore(), emit);
  const memo: StructuredCapabilityMemo = new Map();
  const runFor = (options: RequestOptions): RequestRun => new RequestRun(config, runtimes, cooldowns, options, emit, fallback);

  async function execute<T>(
    options: RequestOptions,
    operation: (run: RequestRun, candidate: Candidate) => Promise<T>,
    structured = false,
  ): Promise<T> {
    const run = runFor(options);
    try {
      for await (const candidate of run.candidates()) {
        try { return await operation(run, candidate); }
        catch (error) {
          if (error instanceof CooldownSkip) continue;
          if (structured && error instanceof KerfError && error.code === "invalid_request") throw error;
          if (!run.canFallback(error, candidate.route)) throw error;
        }
      }
      throw new KerfError("internal");
    } finally { run.dispose(); }
  }

  return {
    complete(request) {
      return execute(request, (run, candidate) => run.complete(candidate, request));
    },
    async *stream(request) {
      const run = runFor(request);
      try {
        for await (const candidate of run.candidates()) {
          let committed = false;
          try {
            for await (const event of run.stream(candidate, request)) {
              committed = true;
              yield event;
            }
            return;
          } catch (error) {
            if (committed || !run.canFallback(error, candidate.route)) throw error;
          }
        }
      } finally { run.dispose(); }
    },
    completeObject(request) {
      return completeStructured(request, operation => execute(request, (run, candidate) => {
        let attempted = false;
        return operation(candidate.route, async prepared => {
          if (attempted) await run.recheckCooldown(candidate);
          attempted = true;
          return run.complete(candidate, prepared);
        }, run.deadline);
      }, true), memo);
    },
    listModels(options) { return buildCatalog(providers, { ...options, timeoutMs: options?.timeoutMs ?? config.timeoutMs }); },
    status(options) { return buildStatus(providers, cooldowns, { ...options, timeoutMs: options?.timeoutMs ?? config.timeoutMs }); },
  };
}
