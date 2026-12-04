import { afterEach, describe, expect, it, vi } from "vitest";

import { createAttemptDeadline, createDeadline } from "../../src/router/deadline.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("createDeadline", () => {
  it("propagates caller aborts immediately to the request and attempt deadlines", () => {
    const caller = new AbortController();
    const deadline = createDeadline(10_000, caller.signal);
    const attempt = createAttemptDeadline(deadline, 5_000);

    expect(deadline.signal.aborted).toBe(false);
    expect(attempt.signal.aborted).toBe(false);

    caller.abort();

    expect(deadline.signal.aborted).toBe(true);
    expect(attempt.signal.aborted).toBe(true);
    expect(deadline.remainingMs()).toBe(0);

    attempt.dispose();
    deadline.dispose();
  });

  it("starts aborted when the caller signal is already aborted", () => {
    const caller = new AbortController();
    caller.abort();

    const deadline = createDeadline(10_000, caller.signal);

    expect(deadline.signal.aborted).toBe(true);
    expect(deadline.remainingMs()).toBe(0);

    deadline.dispose();
  });

  it("never resets the request-wide deadline for later attempts", () => {
    vi.useFakeTimers();

    const deadline = createDeadline(100);
    vi.advanceTimersByTime(60);

    const firstAttempt = createAttemptDeadline(deadline);
    expect(firstAttempt.signal.aborted).toBe(false);
    expect(deadline.remainingMs()).toBe(40);

    vi.advanceTimersByTime(40);

    expect(firstAttempt.signal.aborted).toBe(true);
    expect(deadline.signal.aborted).toBe(true);

    const lateAttempt = createAttemptDeadline(deadline);
    expect(lateAttempt.signal.aborted).toBe(true);

    lateAttempt.dispose();
    firstAttempt.dispose();
    deadline.dispose();
  });

  it("expires a shorter provider attempt deadline while leaving the global deadline alive", () => {
    vi.useFakeTimers();

    const deadline = createDeadline(1_000);
    const firstAttempt = createAttemptDeadline(deadline, 200);

    vi.advanceTimersByTime(200);

    expect(firstAttempt.signal.aborted).toBe(true);
    expect(deadline.signal.aborted).toBe(false);
    expect(deadline.remainingMs()).toBe(800);

    const secondAttempt = createAttemptDeadline(deadline, 200);
    expect(secondAttempt.signal.aborted).toBe(false);

    vi.advanceTimersByTime(800);

    expect(deadline.signal.aborted).toBe(true);
    expect(secondAttempt.signal.aborted).toBe(true);

    secondAttempt.dispose();
    firstAttempt.dispose();
    deadline.dispose();
  });

  it("clamps a longer provider timeout to the global deadline", () => {
    vi.useFakeTimers();

    const deadline = createDeadline(150);
    const attempt = createAttemptDeadline(deadline, 5_000);

    expect(attempt.remainingMs()).toBe(150);

    vi.advanceTimersByTime(150);

    expect(deadline.signal.aborted).toBe(true);
    expect(attempt.signal.aborted).toBe(true);
    expect(attempt.remainingMs()).toBe(0);

    attempt.dispose();
    deadline.dispose();
  });

  it("tracks the remaining request-wide budget while the deadline is live", () => {
    vi.useFakeTimers();

    const deadline = createDeadline(1_000);
    const attempt = createAttemptDeadline(deadline, 300);

    expect(deadline.remainingMs()).toBe(1_000);
    expect(attempt.remainingMs()).toBe(300);

    vi.advanceTimersByTime(100);

    expect(deadline.remainingMs()).toBe(900);
    expect(attempt.remainingMs()).toBe(200);

    attempt.dispose();
    deadline.dispose();
  });

  it("dispose clears timers and abort listeners without aborting the deadline", () => {
    vi.useFakeTimers();

    const caller = new AbortController();
    const deadline = createDeadline(1_000, caller.signal);
    const attempt = createAttemptDeadline(deadline, 500);

    expect(vi.getTimerCount()).toBe(2);

    attempt.dispose();
    expect(vi.getTimerCount()).toBe(1);

    deadline.dispose();
    expect(vi.getTimerCount()).toBe(0);

    deadline.dispose();
    attempt.dispose();
    expect(vi.getTimerCount()).toBe(0);

    caller.abort();
    expect(deadline.signal.aborted).toBe(false);
  });
});
