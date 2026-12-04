import { randomUUID } from "node:crypto";
import { type FileHandle, lstat, mkdir, open, readFile, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";

interface LockMetadata {
  pid: number;
  token: string;
}

interface FileIdentity {
  dev: bigint;
  ino: bigint;
}

interface LockSnapshot {
  identity: FileIdentity;
  owner: LockMetadata;
}

type LockReadResult =
  | { status: "present"; snapshot: LockSnapshot }
  | { status: "missing" }
  | { status: "invalid" };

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

function isDeadOtherOwner(owner: LockMetadata | undefined): owner is LockMetadata {
  return owner !== undefined && owner.pid !== process.pid && isProcessDead(owner.pid);
}

function sameFileIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

async function unlinkIfSameFile(filePath: string, expected: FileIdentity): Promise<void> {
  try {
    const current = await lstat(filePath, { bigint: true });
    if (sameFileIdentity(current, expected)) {
      await unlink(filePath);
    }
  } catch (error) {
    if (getErrorCode(error) === "ENOENT") {
      return;
    }
    throw error;
  }
}

async function createExclusiveMetadataFile(
  filePath: string,
  payload: string,
): Promise<FileIdentity> {
  const handle = await open(filePath, "wx", 0o600);
  let identity: FileIdentity | undefined;
  let closed = false;
  try {
    const stats = await handle.stat({ bigint: true });
    identity = { dev: stats.dev, ino: stats.ino };
    await handle.writeFile(payload, "utf8");
    await handle.close();
    closed = true;
    return identity;
  } catch (initError) {
    if (!closed) {
      await handle.close().catch(() => {});
    }
    if (identity !== undefined) {
      await unlinkIfSameFile(filePath, identity).catch(() => {});
    }
    throw initError;
  }
}

async function readLockSnapshot(filePath: string): Promise<LockReadResult> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(filePath, "r");
    const stats = await handle.stat({ bigint: true });
    const raw = await handle.readFile("utf8");
    const owner = parseLockMetadata(raw);
    if (!owner) {
      return { status: "invalid" };
    }
    return {
      status: "present",
      snapshot: {
        identity: { dev: stats.dev, ino: stats.ino },
        owner,
      },
    };
  } catch (error) {
    if (getErrorCode(error) === "ENOENT") {
      return { status: "missing" };
    }
    return { status: "invalid" };
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => {});
    }
  }
}

async function tryClearDeadReclaimGuard(reclaimPath: string): Promise<void> {
  const initial = await readLockSnapshot(reclaimPath);
  if (initial.status !== "present" || !isDeadOtherOwner(initial.snapshot.owner)) {
    return;
  }

  const confirmed = await readLockSnapshot(reclaimPath);
  if (
    confirmed.status !== "present" ||
    !sameFileIdentity(confirmed.snapshot.identity, initial.snapshot.identity) ||
    confirmed.snapshot.owner.pid !== initial.snapshot.owner.pid ||
    confirmed.snapshot.owner.token !== initial.snapshot.owner.token ||
    !isDeadOtherOwner(confirmed.snapshot.owner)
  ) {
    return;
  }

  await unlinkIfSameFile(reclaimPath, confirmed.snapshot.identity).catch(() => {});
}

async function tryClearDeadOwnerLock(lockPath: string): Promise<boolean> {
  const initial = await readLockSnapshot(lockPath);
  if (initial.status === "missing") {
    return true;
  }
  if (initial.status !== "present" || !isDeadOtherOwner(initial.snapshot.owner)) {
    return false;
  }

  const reclaimPath = `${lockPath}.reclaim`;
  const reclaimToken = randomUUID();
  const reclaimPayload = JSON.stringify({ pid: process.pid, token: reclaimToken });

  let reclaimIdentity: FileIdentity;
  try {
    reclaimIdentity = await createExclusiveMetadataFile(reclaimPath, reclaimPayload);
  } catch (error) {
    if (getErrorCode(error) === "EEXIST") {
      await tryClearDeadReclaimGuard(reclaimPath);
      return false;
    }
    throw error;
  }

  try {
    const confirmed = await readLockSnapshot(lockPath);
    if (confirmed.status === "missing") {
      return true;
    }
    if (
      confirmed.status !== "present" ||
      !sameFileIdentity(confirmed.snapshot.identity, initial.snapshot.identity) ||
      confirmed.snapshot.owner.pid !== initial.snapshot.owner.pid ||
      confirmed.snapshot.owner.token !== initial.snapshot.owner.token ||
      !isDeadOtherOwner(confirmed.snapshot.owner)
    ) {
      return false;
    }

    try {
      await unlink(lockPath);
      return true;
    } catch (error) {
      return getErrorCode(error) === "ENOENT";
    }
  } finally {
    await releaseLock(reclaimPath, reclaimToken, reclaimIdentity).catch(() => {});
  }
}

async function releaseLock(
  filePath: string,
  expectedToken: string,
  expectedIdentity: FileIdentity,
): Promise<void> {
  try {
    const current = await lstat(filePath, { bigint: true });
    if (!sameFileIdentity(current, expectedIdentity)) {
      return;
    }

    const raw = await readFile(filePath, "utf8");
    const owner = parseLockMetadata(raw);
    if (owner?.token === expectedToken) {
      await unlink(filePath);
    }
  } catch (error) {
    if (getErrorCode(error) === "ENOENT") {
      return;
    }
    throw error;
  }
}

function createTimeoutError(
  effectiveTimeoutMs: number,
  lockPath: string,
  cause: unknown,
): Error {
  return new Error(`Timed out waiting for file lock after ${effectiveTimeoutMs}ms: ${lockPath}`, {
    cause,
  });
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
  const deadline = performance.now() + effectiveTimeoutMs;
  const token = randomUUID();
  const payload = JSON.stringify({ pid: process.pid, token });

  await mkdir(dirname(lockPath), { recursive: true });

  let lockIdentity: FileIdentity;
  while (true) {
    try {
      lockIdentity = await createExclusiveMetadataFile(lockPath, payload);
      break;
    } catch (error) {
      if (getErrorCode(error) !== "EEXIST") {
        throw error;
      }

      if (deadline - performance.now() <= 0) {
        throw createTimeoutError(effectiveTimeoutMs, lockPath, error);
      }

      if (await tryClearDeadOwnerLock(lockPath)) {
        if (deadline - performance.now() <= 0) {
          throw createTimeoutError(effectiveTimeoutMs, lockPath, error);
        }
        continue;
      }

      const remainingMs = deadline - performance.now();
      if (remainingMs <= 0) {
        throw createTimeoutError(effectiveTimeoutMs, lockPath, error);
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
    await releaseLock(lockPath, token, lockIdentity);
  }
}
