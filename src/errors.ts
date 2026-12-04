import type { AttemptFailure, ErrorCode, Route } from "./types.js";

const DEFAULT_MAX_RETRY_AFTER_MS = 86_400_000;

const ERROR_MESSAGES: Readonly<Record<ErrorCode, string>> = {
  rate_limited: "Provider rate limit exceeded",
  provider_unavailable: "Provider is temporarily unavailable",
  timeout: "Generation request timed out",
  aborted: "Generation request was aborted",
  auth: "Provider authentication failed",
  policy: "Request rejected by provider policy",
  invalid_request: "Invalid generation request",
  unsupported_capability: "Route does not support the requested capability",
  model_not_allowed: "Model is not permitted by the provider allowlist",
  route_unresolved: "Could not resolve a unique route for the request",
  invalid_output: "Model output failed structured validation",
  routes_exhausted: "All candidate routes were exhausted",
  configuration: "Invalid router configuration",
  internal: "Internal router error",
};

const DELTA_SECONDS_RE = /^\d+$/;
const IMF_FIXDATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const RFC850_DATE_RE =
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT$/;
const ASCTIME_DATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?:\d{2}| \d) \d{2}:\d{2}:\d{2} \d{4}$/;

function copyRoute(route: Route): Route {
  return {
    provider: route.provider,
    model: route.model,
  };
}

function copyAttemptFailure(attempt: AttemptFailure): AttemptFailure {
  if (attempt.outcome === "failed") {
    return {
      route: copyRoute(attempt.route),
      outcome: "failed",
      code: attempt.code,
    };
  }
  return {
    route: copyRoute(attempt.route),
    outcome: "skipped",
    reason: attempt.reason,
  };
}

export interface KerfErrorOptions {
  route?: Route;
  status?: number;
  retryAfterMs?: number;
}

export class KerfError extends Error {
  readonly code: ErrorCode;
  readonly route?: Route;
  readonly status?: number;
  readonly retryAfterMs?: number;

  constructor(code: ErrorCode, options?: KerfErrorOptions) {
    super(ERROR_MESSAGES[code]);
    this.name = "KerfError";
    this.code = code;

    if (options?.route !== undefined) {
      this.route = copyRoute(options.route);
    }
    if (options?.status !== undefined) {
      this.status = options.status;
    }
    if (options?.retryAfterMs !== undefined) {
      this.retryAfterMs = options.retryAfterMs;
    }

    Object.setPrototypeOf(this, new.target.prototype);
  }

  toJSON(): Record<string, unknown> {
    const serialized: Record<string, unknown> = {
      name: this.name,
      message: this.message,
      code: this.code,
    };

    if (this.route !== undefined) {
      serialized.route = copyRoute(this.route);
    }
    if (this.status !== undefined) {
      serialized.status = this.status;
    }
    if (this.retryAfterMs !== undefined) {
      serialized.retryAfterMs = this.retryAfterMs;
    }

    return serialized;
  }
}

export class ModelNotAllowedError extends KerfError {
  constructor(route: Route) {
    super("model_not_allowed", { route });
    this.name = "ModelNotAllowedError";
  }
}

export class RoutesExhaustedError extends KerfError {
  readonly attempts: readonly AttemptFailure[];

  constructor(attempts: readonly AttemptFailure[]) {
    super("routes_exhausted");
    this.name = "RoutesExhaustedError";
    this.attempts = Object.freeze(attempts.map(copyAttemptFailure));
  }
}

function isHttpDate(value: string): boolean {
  return IMF_FIXDATE_RE.test(value) || RFC850_DATE_RE.test(value) || ASCTIME_DATE_RE.test(value);
}

export function parseRetryAfter(
  value: string | null | undefined,
  now: number = Date.now(),
  maxMs: number = DEFAULT_MAX_RETRY_AFTER_MS,
): number | undefined {
  if (value == null) {
    return undefined;
  }

  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  const effectiveMaxMs = Number.isFinite(maxMs) ? Math.max(0, maxMs) : DEFAULT_MAX_RETRY_AFTER_MS;

  if (DELTA_SECONDS_RE.test(trimmed)) {
    const seconds = Number(trimmed);
    return Math.min(seconds * 1_000, effectiveMaxMs);
  }

  if (!isHttpDate(trimmed) || !Number.isFinite(now)) {
    return undefined;
  }

  const parsedMs = Date.parse(trimmed);
  if (Number.isNaN(parsedMs)) {
    return undefined;
  }

  const deltaMs = parsedMs - now;
  if (deltaMs <= 0) {
    return 0;
  }

  return Math.min(deltaMs, effectiveMaxMs);
}
