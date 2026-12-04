import { KerfError } from "../errors.js";
import type { Route } from "../types.js";

export interface Deadline {
  readonly signal: AbortSignal;
  remainingMs(): number;
  dispose(): void;
}

export function createDeadline(timeoutMs: number, callerSignal?: AbortSignal): Deadline {
  const controller = new AbortController();
  const expiresAt = performance.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const dispose = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    callerSignal?.removeEventListener("abort", abort);
  };
  const abort = (): void => {
    controller.abort(callerSignal?.reason);
    dispose();
  };
  const expire = (): void => {
    const remaining = expiresAt - performance.now();
    if (remaining > 0) {
      timer = setTimeout(expire, Math.min(Math.ceil(remaining), 2_147_483_647));
    } else {
      controller.abort(new KerfError("timeout"));
      dispose();
    }
  };

  if (callerSignal?.aborted) abort();
  else {
    callerSignal?.addEventListener("abort", abort, { once: true });
    expire();
  }

  return {
    signal: controller.signal,
    remainingMs: () => controller.signal.aborted ? 0 : Math.max(0, expiresAt - performance.now()),
    dispose,
  };
}

export function createAttemptDeadline(deadline: Deadline, providerTimeoutMs?: number): Deadline {
  return createDeadline(Math.min(deadline.remainingMs(), providerTimeoutMs ?? Infinity), deadline.signal);
}

export function checkDeadline(deadline: Deadline, callerSignal?: AbortSignal, route?: Route): void {
  if (callerSignal?.aborted) throw new KerfError("aborted", { route });
  if (deadline.signal.aborted || deadline.remainingMs() <= 0) throw new KerfError("timeout", { route });
}

// Race even non-cooperative custom transports against cancellation.
export function cancellable<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const abort = (): void => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return operation();
    }).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export function requestDeadline(timeoutMs: number, signal?: AbortSignal): Deadline {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new KerfError("invalid_request");
  return createDeadline(timeoutMs, signal);
}
