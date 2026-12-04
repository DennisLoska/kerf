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

  it("redacts URLs in route metadata to origin-only, stripping userinfo, path secrets, query secrets, and fragments", () => {
    const leakyRoute: Route = {
      provider: "https://user:secret@host/secret-path?api_key=sk-123#frag-token",
      model: "https://host/bot123:secret/v1",
    };

    const error = new KerfError("auth", { route: leakyRoute, status: 401 });
    const json = error.toJSON();
    const serialized = JSON.stringify(error);

    expect(error.route).toEqual({
      provider: "https://host",
      model: "https://host",
    });
    expect(json.route).toEqual({
      provider: "https://host",
      model: "https://host",
    });
    expect(serialized).not.toContain("user:secret");
    expect(serialized).not.toContain("secret-path");
    expect(serialized).not.toContain("bot123:secret");
    expect(serialized).not.toContain("secret");
    expect(serialized).not.toContain("api_key");
    expect(serialized).not.toContain("sk-123");
    expect(serialized).not.toContain("frag-token");

    const customSchemeError = new KerfError("auth", {
      route: {
        provider: "http://token@host",
        model: "custom://user:pass@host:8443/secret-path?key=1#frag",
      },
    });
    expect(customSchemeError.route).toEqual({
      provider: "http://host",
      model: "custom://host:8443",
    });
    expect(customSchemeError.toJSON().route).toEqual({
      provider: "http://host",
      model: "custom://host:8443",
    });
    expect(JSON.stringify(customSchemeError)).not.toContain("token@");
    expect(JSON.stringify(customSchemeError)).not.toContain("pass");
    expect(JSON.stringify(customSchemeError)).not.toContain("secret-path");
    expect(JSON.stringify(customSchemeError)).not.toContain("key=1");
  });

  it("strips embedded credential-bearing URLs while preserving ordinary route identifiers", () => {
    const ordinaryRoute: Route = {
      provider: "opencode-go",
      model: "opencode-go/deepseek-v4.1-flash",
    };
    const embeddedRoute: Route = {
      provider: "proxy https://alice:s3cr3t@proxy.internal/bot123:secret/v1?token=xyz",
      model: "gpt-6.2-sol",
    };

    const ordinaryError = new KerfError("rate_limited", { route: ordinaryRoute });
    expect(ordinaryError.route).toEqual(ordinaryRoute);
    expect(ordinaryError.toJSON().route).toEqual(ordinaryRoute);

    const embeddedError = new KerfError("provider_unavailable", { route: embeddedRoute });
    expect(embeddedError.route).toEqual({
      provider: "proxy https://proxy.internal",
      model: "gpt-6.2-sol",
    });
    expect(JSON.stringify(embeddedError)).not.toContain("alice");
    expect(JSON.stringify(embeddedError)).not.toContain("s3cr3t");
    expect(JSON.stringify(embeddedError)).not.toContain("bot123:secret");
    expect(JSON.stringify(embeddedError)).not.toContain("token=xyz");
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
    expect(error.message).toBe("All routes were exhausted");
  });

  it("keeps attempts out of the allowlisted serialized form", () => {
    const error = new RoutesExhaustedError(attempts);

    expect(error.toJSON()).toEqual({
      name: error.name,
      message: error.message,
      code: "routes_exhausted",
    });
  });

  it("sanitizes credential-bearing URLs in attempt routes while preserving ordinary IDs", () => {
    const leakyAttempts: readonly AttemptFailure[] = [
      {
        route: {
          provider: "https://user:secret@host/secret-path?api_key=sk-123",
          model: "http://token@host/bot123:secret/models?key=xyz",
        },
        outcome: "failed",
        code: "auth",
      },
      {
        route: {
          provider: "opencode-go",
          model: "opencode-go/deepseek-v4.1-flash",
        },
        outcome: "skipped",
        reason: "cooldown",
      },
    ];

    const error = new RoutesExhaustedError(leakyAttempts);
    expect(error.attempts[0]?.route).toEqual({
      provider: "https://host",
      model: "http://host",
    });
    expect(error.attempts[1]?.route).toEqual({
      provider: "opencode-go",
      model: "opencode-go/deepseek-v4.1-flash",
    });

    const attemptsJson = JSON.stringify(error.attempts);
    expect(attemptsJson).not.toContain("secret");
    expect(attemptsJson).not.toContain("secret-path");
    expect(attemptsJson).not.toContain("bot123");
    expect(attemptsJson).not.toContain("sk-123");
    expect(attemptsJson).not.toContain("token@");
    expect(attemptsJson).not.toContain("key=xyz");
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

  it.each([
    "Sun, 31 Feb 2026 00:00:00 GMT",
    "Wed, 31 Apr 2026 12:00:00 GMT",
    "Wed, 01 Jan 2026 25:00:00 GMT",
    "Fri, 29 Feb 2026 12:00:00 GMT",
    "Fri, 04 Dec 2026 12:60:00 GMT",
    "Fri, 04 Dec 2026 12:00:61 GMT",
  ])("returns undefined for impossible HTTP-date %j", (value) => {
    const now = Date.UTC(2026, 0, 1, 0, 0, 0);
    expect(parseRetryAfter(value, now)).toBeUndefined();
  });

  it("parses obsolete asctime HTTP-dates as UTC regardless of local timezone", () => {
    const targetUtc = Date.UTC(2026, 11, 4, 12, 0, 0);
    const now = targetUtc - 30_000;

    expect(parseRetryAfter("Fri Dec  4 12:00:00 2026", now)).toBe(30_000);
    expect(parseRetryAfter("Fri Dec  4 12:00:00 2026", targetUtc)).toBe(0);
  });

  it("parses RFC 850 HTTP-dates in UTC with RFC 9110 two-digit year resolution", () => {
    const now = Date.UTC(2026, 11, 4, 11, 59, 0);

    expect(parseRetryAfter("Friday, 04-Dec-26 12:00:00 GMT", now)).toBe(60_000);
    // 94 is >50 years in the future from 2026 (2094), so RFC 9110 resolves it to 1994 (in the past -> 0)
    expect(parseRetryAfter("Sunday, 06-Nov-94 08:49:37 GMT", now)).toBe(0);
  });

  it("compares full UTC timestamps at the RFC 850 50-year boundary", () => {
    const now = Date.UTC(2026, 11, 4, 12, 0, 0);

    // Exactly 50 years ahead (2076-12-04T12:00:00Z) is NOT more than 50 years in the future -> stays 2076 (clamped)
    expect(parseRetryAfter("Friday, 04-Dec-76 12:00:00 GMT", now)).toBe(86_400_000);
    // One day before the 50-year boundary -> stays 2076 (clamped)
    expect(parseRetryAfter("Thursday, 03-Dec-76 12:00:00 GMT", now)).toBe(86_400_000);
    // One second past the 50-year boundary (2076-12-04T12:00:01Z) -> >50 years ahead -> resolves to 1976 (past -> 0)
    expect(parseRetryAfter("Friday, 04-Dec-76 12:00:01 GMT", now)).toBe(0);
    // One day past the 50-year boundary in the same calendar year -> resolves to 1976 (past -> 0)
    expect(parseRetryAfter("Saturday, 05-Dec-76 12:00:00 GMT", now)).toBe(0);

    // Century rollover: 2099-12-31T23:59:00Z + 1 minute -> 2100-01-01T00:00:00Z
    const turnOfCentury = Date.UTC(2099, 11, 31, 23, 59, 0);
    expect(parseRetryAfter("Friday, 01-Jan-00 00:00:00 GMT", turnOfCentury)).toBe(60_000);
  });

  it("returns undefined for HTTP-dates when now is not finite", () => {
    expect(parseRetryAfter("Fri, 04 Dec 2026 12:00:00 GMT", Number.NaN)).toBeUndefined();
    expect(parseRetryAfter("Fri, 04 Dec 2026 12:00:00 GMT", Number.POSITIVE_INFINITY)).toBeUndefined();
  });

  it("strips credentials and path from malformed URL-like route identifiers via fallback sanitizer", () => {
    const err = new KerfError("auth", {
      route: {
        provider: "https://user:super-secret@[bad-host:99999/secret-path?api_key=tok",
        model: "prefix https://tok:hidden@[bad-host/p?x=1",
      },
    });
    expect(err.route).toEqual({
      provider: "https://[bad-host:99999",
      model: "prefix https://[bad-host",
    });
    expect(JSON.stringify(err.toJSON())).not.toContain("super-secret");
    expect(JSON.stringify(err.toJSON())).not.toContain("secret-path");
    expect(JSON.stringify(err.toJSON())).not.toContain("hidden");
  });
});
