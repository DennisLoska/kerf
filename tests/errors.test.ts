import { describe, expect, it } from "vitest";

import {
  KerfError,
  ModelNotAllowedError,
  RoutesExhaustedError,
  parseRetryAfter,
} from "../src/errors.js";
import type { AttemptFailure, ErrorCode, Route } from "../src/types.js";

const errorCodes = [
  "rate_limited",
  "provider_unavailable",
  "timeout",
  "aborted",
  "auth",
  "policy",
  "invalid_request",
  "unsupported_capability",
  "model_not_allowed",
  "route_unresolved",
  "invalid_output",
  "routes_exhausted",
  "configuration",
  "internal",
] as const satisfies readonly ErrorCode[];

const route: Route = { provider: "openai", model: "gpt-6-luna" };

describe("KerfError", () => {
  it.each(errorCodes)("retains the %s code", (code) => {
    const error = new KerfError(code);

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(KerfError);
    expect(error.code).toBe(code);
    expect(typeof error.name).toBe("string");
    expect(error.message.length).toBeGreaterThan(0);
  });

  it("retains allowlisted diagnostic metadata", () => {
    const error = new KerfError("rate_limited", {
      route,
      status: 429,
      retryAfterMs: 5_000,
    });

    expect(error.code).toBe("rate_limited");
    expect(error.route).toEqual(route);
    expect(error.status).toBe(429);
    expect(error.retryAfterMs).toBe(5_000);
  });

  it("serializes only allowlisted fields", () => {
    const error = new KerfError("auth", { route, status: 401, retryAfterMs: 5_000 });

    expect(error.toJSON()).toEqual({
      name: error.name,
      message: error.message,
      code: "auth",
      route,
      status: 401,
      retryAfterMs: 5_000,
    });
  });

  it("serializes errors without optional metadata using only the allowlist", () => {
    const error = new KerfError("timeout");

    expect(error.toJSON()).toEqual({
      name: error.name,
      message: error.message,
      code: "timeout",
    });
  });

  it("never leaks causes, stacks, bodies, headers, credentials, or credential-bearing URLs", () => {
    const leaky = {
      apiKey: "sk-live-secret-value",
      authorization: "Bearer sk-live-secret-value",
      body: '{"error":"invalid api key sk-live-secret-value"}',
      url: "https://api.example.test/v1?api_key=sk-live-secret-value",
      stack: "at SecretTransport.complete (/secret/path.ts:1:1)",
    };

    const error = new KerfError("internal", { status: 500 });
    Object.assign(error as unknown as Record<string, unknown>, {
      cause: leaky,
      response: leaky,
      headers: leaky,
      apiKey: "sk-live-secret-value",
    });

    const json = error.toJSON();
    expect(json).toEqual({
      name: error.name,
      message: error.message,
      code: "internal",
      status: 500,
    });

    const serialized = JSON.stringify(error);
    expect(serialized).not.toContain("sk-live-secret-value");
    expect(serialized).not.toContain("Bearer");
    expect(serialized).not.toContain("api_key");
    expect(serialized).not.toContain("at SecretTransport");
    expect(json).not.toHaveProperty("cause");
    expect(json).not.toHaveProperty("stack");
    expect(json).not.toHaveProperty("headers");
    expect(json).not.toHaveProperty("response");
  });
});

describe("ModelNotAllowedError", () => {
  it("carries model_not_allowed and the requested route", () => {
    const error = new ModelNotAllowedError(route);

    expect(error).toBeInstanceOf(KerfError);
    expect(error.code).toBe("model_not_allowed");
    expect(error.route).toEqual(route);
    expect(error.message.length).toBeGreaterThan(0);
    expect(error.toJSON()).toEqual({
      name: error.name,
      message: error.message,
      code: "model_not_allowed",
      route,
    });
  });
});

describe("RoutesExhaustedError", () => {
  const attempts: readonly AttemptFailure[] = [
    { route: { provider: "openai", model: "gpt-6-luna" }, outcome: "failed", code: "rate_limited" },
    {
      route: { provider: "anthropic", model: "claude-haiku-5-5" },
      outcome: "skipped",
      reason: "cooldown",
    },
  ];

  it("carries routes_exhausted and the sanitized attempts", () => {
    const error = new RoutesExhaustedError(attempts);

    expect(error).toBeInstanceOf(KerfError);
    expect(error.code).toBe("routes_exhausted");
    expect(error.attempts).toEqual(attempts);
    expect(error.message.length).toBeGreaterThan(0);
  });

  it("keeps attempts out of the allowlisted serialized form", () => {
    const error = new RoutesExhaustedError(attempts);

    expect(error.toJSON()).toEqual({
      name: error.name,
      message: error.message,
      code: "routes_exhausted",
    });
  });
});

describe("parseRetryAfter", () => {
  it("parses integer delta-seconds into milliseconds", () => {
    expect(parseRetryAfter("5")).toBe(5_000);
    expect(parseRetryAfter("0")).toBe(0);
    expect(parseRetryAfter("120")).toBe(120_000);
  });

  it("parses HTTP-date values relative to now", () => {
    const now = Date.UTC(2026, 11, 4, 12, 0, 0);

    expect(parseRetryAfter(new Date(now + 5_000).toUTCString(), now)).toBe(5_000);
    expect(parseRetryAfter(new Date(now).toUTCString(), now)).toBe(0);
    expect(parseRetryAfter(new Date(now - 5_000).toUTCString(), now)).toBe(0);
  });

  it.each([null, undefined, "", "   ", "-1", "abc", "5.5", "five"])(
    "returns undefined for malformed value %j",
    (value) => {
      expect(parseRetryAfter(value)).toBeUndefined();
    },
  );

  it("clamps delays to the default maximum of one day", () => {
    expect(parseRetryAfter("999999999")).toBe(86_400_000);

    const now = Date.UTC(2026, 11, 4, 12, 0, 0);
    expect(parseRetryAfter(new Date(now + 2 * 86_400_000).toUTCString(), now)).toBe(86_400_000);
  });

  it("honors a custom maximum", () => {
    expect(parseRetryAfter("100", undefined, 1_000)).toBe(1_000);
    expect(parseRetryAfter("1", undefined, 1_000)).toBe(1_000);
    expect(parseRetryAfter("0", undefined, 1_000)).toBe(0);
  });
});
