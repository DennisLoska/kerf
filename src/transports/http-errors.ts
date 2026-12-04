import { KerfError, markNonResponseFormatCapabilityError, parseRetryAfter } from "../errors.js";
import type { KerfErrorOptions } from "../errors.js";
import type { Route } from "../types.js";

export interface ClassifyHttpFailureInput {
  route?: Route;
  status?: number;
  providerCode?: string;
  parameter?: string;
  retryAfter?: string | null;
  signal?: AbortSignal;
  networkFailure?: boolean;
}

const POLICY_CODES = new Set([
  "content_policy_violation",
  "policy_violation",
  "content_filter",
  "safety_violation",
]);

const UNSUPPORTED_CAPABILITY_CODES = new Set([
  "unsupported_parameter",
  "unsupported_value",
  "unknown_parameter",
  "unsupported_feature",
  "feature_not_supported",
]);

const UNSUPPORTED_CAPABILITY_PARAMETERS = new Set([
  "response_format",
  "prompt_cache_key",
]);

function normalizeToken(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : undefined;
}

function errorOptions(
  route: Route | undefined,
  status?: number,
  retryAfterMs?: number,
): KerfErrorOptions {
  return {
    ...(route !== undefined ? { route } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

export function classifyHttpFailure(input: ClassifyHttpFailureInput): KerfError {
  const { route, status, signal, networkFailure } = input;

  if (signal?.aborted === true) {
    return new KerfError("aborted", errorOptions(route));
  }

  if (networkFailure === true) {
    return new KerfError("provider_unavailable", errorOptions(route));
  }

  const retryAfterMs = parseRetryAfter(input.retryAfter);
  const providerCode = normalizeToken(input.providerCode);
  const parameter = normalizeToken(input.parameter);

  if (status === 429) {
    return new KerfError("rate_limited", errorOptions(route, status, retryAfterMs));
  }

  if (status === 408) {
    return new KerfError("timeout", errorOptions(route, status));
  }

  if (status !== undefined && status >= 500 && status <= 599) {
    return new KerfError("provider_unavailable", errorOptions(route, status, retryAfterMs));
  }

  if (status === 401 || status === 403) {
    if (providerCode !== undefined && POLICY_CODES.has(providerCode)) {
      return new KerfError("policy", errorOptions(route, status));
    }
    return new KerfError("auth", errorOptions(route, status));
  }

  if (status === 400 || status === 422) {
    if (providerCode !== undefined && POLICY_CODES.has(providerCode)) {
      return new KerfError("policy", errorOptions(route, status));
    }

    if (parameter !== undefined && !UNSUPPORTED_CAPABILITY_PARAMETERS.has(parameter)) {
      return new KerfError("invalid_request", errorOptions(route, status));
    }

    if (providerCode !== undefined) {
      if (UNSUPPORTED_CAPABILITY_CODES.has(providerCode)) {
        const error = new KerfError("unsupported_capability", errorOptions(route, status));
        return parameter !== undefined && parameter !== "response_format"
          ? markNonResponseFormatCapabilityError(error)
          : error;
      }
      return new KerfError("invalid_request", errorOptions(route, status));
    }

    if (parameter !== undefined && UNSUPPORTED_CAPABILITY_PARAMETERS.has(parameter)) {
      const error = new KerfError("unsupported_capability", errorOptions(route, status));
      return parameter !== "response_format"
        ? markNonResponseFormatCapabilityError(error)
        : error;
    }

    return new KerfError("invalid_request", errorOptions(route, status));
  }

  if (status !== undefined && status >= 400 && status <= 499) {
    return new KerfError("invalid_request", errorOptions(route, status));
  }

  return new KerfError("internal", errorOptions(route, status));
}
