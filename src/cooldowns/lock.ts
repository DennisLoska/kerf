import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { dirname } from "node:path";

interface LockMetadata {
  pid: number;
  token: string;
}

const MIN_RETRY_DELAY_MS = 10;
const RETRY_JITTER_MS = 25;

function getErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const { code } = error as { code?: unknown };
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function parseLockMetadata(raw: string): LockMetadata | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }

  if (typeof parsed !== "object" || parsed === null) {
    return undefined;
  }

  const candidate = parsed as Record<string, unknown>;
  if (
    typeof candidate.pid !== "number" ||
    !Number.isInteger(candidate.pid) ||
    candidate.pid <= 0 ||
    typeof candidate.token !== "string" ||
    candidate.token.length === 0
  ) {
    return undefined;
  }

  return {
    pid: candidate.pid,
    token: candidate.token,
  };
}

function isProcessDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return getErrorCode(error) === "ESRCH";
  }
}

async function tryClearDeadOwnerLock(lockPath: string): Promise<boolean> {
  let raw: string;
  try {
    raw = await readFile(lockPath, "utf8");
  } catch {
    return false;
  }

  const owner = parseLockMetadata(raw);
  if (!owner || owner.pid === process.pid || !isProcessDead(owner.pid)) {
    return false;
  }

  try {
    const confirmedRaw = await readFile(lockPath, "utf8");
    const confirmedOwner = parseLockMetadata(confirmedRaw);
    if (!confirmedOwner || confirmedOwner.token !== owner.token) {
      return false;
    }

    await unlink(lockPath);
    return true;
  } catch (error) {
    return getErrorCode(error) === "ENOENT";
  }
}

async function releaseLock(lockPath: string, expectedToken: string): Promise<void> {
  try {
    const raw = await readFile(lockPath, "utf8");
    const owner = parseLockMetadata(raw);
    if (owner?.token === expectedToken) {
      await unlink(lockPath);
    }
  } catch (error) {
    if (getErrorCode(error) === "ENOENT") {
      return;
    }
    throw error;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function withFileLock<T>(
  path: string,
  timeoutMs: number,
  operation: () => Promise<T>,
): Promise<T> {
  const lockPath = `${path}.lock`;
  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
  const deadline = Date.now() + effectiveTimeoutMs;
  const token = randomUUID();
  const payload = JSON.stringify({ pid: process.pid, token });

  await mkdir(dirname(lockPath), { recursive: true });

  while (true) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      let closed = false;
      try {
        await handle.writeFile(payload, "utf8");
        await handle.close();
        closed = true;
      } catch (initError) {
        if (!closed) {
          await handle.close().catch(() => {});
        }
        await unlink(lockPath).catch(() => {});
        throw initError;
      }
      break;
    } catch (error) {
      if (getErrorCode(error) !== "EEXIST") {
        throw error;
      }

      if (await tryClearDeadOwnerLock(lockPath)) {
        continue;
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new Error(`Timed out waiting for file lock after ${effectiveTimeoutMs}ms: ${lockPath}`, {
          cause: error,
        });
      }

      const delayMs = Math.min(
        remainingMs,
        MIN_RETRY_DELAY_MS + Math.floor(Math.random() * RETRY_JITTER_MS),
      );
      await sleep(delayMs);
    }
  }

  try {
    return await operation();
  } finally {
    await releaseLock(lockPath, token);
  }
}
