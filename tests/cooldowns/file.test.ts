import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fileCooldownStore } from "../../src/cooldowns/file.js";
import { withFileLock } from "../../src/cooldowns/lock.js";
import type { Cooldown } from "../../src/types.js";

interface CooldownSnapshot {
  version: number;
  cooldowns: Cooldown[];
}

let directory: string;
let storePath: string;

function cooldown(key: string, until: number, reason: Cooldown["reason"] = "rate_limited"): Cooldown {
  return { key, provider: "opencode-go", until, reason };
}

async function readSnapshot(path: string): Promise<CooldownSnapshot> {
  return JSON.parse(await readFile(path, "utf8")) as CooldownSnapshot;
}

async function withEnv(
  overrides: Readonly<Record<string, string | undefined>>,
  run: () => Promise<void>,
): Promise<void> {
  const previous = new Map<string, string | undefined>();

  for (const [name, value] of Object.entries(overrides)) {
    previous.set(name, process.env[name]);
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }

  try {
    await run();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "kerf-cooldowns-"));
  storePath = join(directory, "cooldowns.json");
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("fileCooldownStore", () => {
  it("shares persisted entries between independent store instances", async () => {
    const writer = fileCooldownStore({ path: storePath });
    const reader = fileCooldownStore({ path: storePath });
    const entry = cooldown("shared", Date.now() + 60_000);

    await writer.set(entry);

    await expect(reader.get("shared")).resolves.toEqual(entry);

    const second = cooldown("second", Date.now() + 30_000, "timeout");
    await reader.set(second);

    const listed = await writer.list();
    expect(listed).toHaveLength(2);
    expect(listed).toEqual(expect.arrayContaining([entry, second]));
  });

  it("merges expiration monotonically", async () => {
    const store = fileCooldownStore({ path: storePath });
    const now = Date.now();

    await store.set(cooldown("subscription", now + 60_000, "rate_limited"));
    await store.set(cooldown("subscription", now + 1_000, "provider_unavailable"));

    await expect(store.get("subscription")).resolves.toEqual(
      cooldown("subscription", now + 60_000, "rate_limited"),
    );

    await store.set(cooldown("subscription", now + 120_000, "timeout"));

    await expect(store.get("subscription")).resolves.toEqual(
      cooldown("subscription", now + 120_000, "timeout"),
    );
  });

  it("creates missing parent directories lazily on write", async () => {
    const nestedPath = join(directory, "nested", "deeper", "cooldowns.json");
    const store = fileCooldownStore({ path: nestedPath });
    const entry = cooldown("created", Date.now() + 60_000);

    await expect(store.get("missing")).resolves.toBeUndefined();
    await expect(store.list()).resolves.toEqual([]);
    await expect(access(join(directory, "nested"))).rejects.toThrow();

    await store.set(entry);

    await expect(access(nestedPath)).resolves.toBeUndefined();
    await expect(store.get("created")).resolves.toEqual(entry);
  });

  it("treats corrupt JSON as empty state and repairs it on the next write", async () => {
    await writeFile(storePath, "{ this is not valid json");
    const store = fileCooldownStore({ path: storePath });
    const entry = cooldown("repaired", Date.now() + 60_000);

    await expect(store.get("repaired")).resolves.toBeUndefined();
    await expect(store.list()).resolves.toEqual([]);

    await store.set(entry);

    const snapshot = await readSnapshot(storePath);
    expect(snapshot.version).toBe(1);
    expect(snapshot.cooldowns).toEqual([entry]);
    await expect(store.get("repaired")).resolves.toEqual(entry);
  });

  it("discards invalid entry shapes safely", async () => {
    const validEntry = cooldown("valid", Date.now() + 60_000);

    await writeFile(
      storePath,
      JSON.stringify({
        version: 1,
        cooldowns: [
          null,
          {},
          { key: 42, provider: "opencode-go", until: Date.now() + 60_000, reason: "rate_limited" },
          { key: "bad-until", provider: "opencode-go", until: "later", reason: "timeout" },
          {
            key: "bad-reason",
            provider: "opencode-go",
            until: Date.now() + 60_000,
            reason: "not-a-reason",
          },
          validEntry,
        ],
      }),
    );

    const store = fileCooldownStore({ path: storePath });

    await expect(store.list()).resolves.toEqual([validEntry]);
    await expect(store.get("bad-reason")).resolves.toBeUndefined();
    await expect(store.get("bad-until")).resolves.toBeUndefined();
    await expect(store.get("valid")).resolves.toEqual(validEntry);
  });

  it("drops expired entries from reads and persisted snapshots", async () => {
    const store = fileCooldownStore({ path: storePath });
    const now = Date.now();

    await store.set(cooldown("expired", now - 1_000, "timeout"));

    await expect(store.get("expired")).resolves.toBeUndefined();
    await expect(store.list()).resolves.toEqual([]);

    await store.set(cooldown("live", now + 60_000, "rate_limited"));

    const snapshot = await readSnapshot(storePath);
    expect(snapshot.cooldowns.map((entry) => entry.key)).toEqual(["live"]);
  });

  it.skipIf(process.platform === "win32")("persists the snapshot with 0o600 permissions", async () => {
    const store = fileCooldownStore({ path: storePath });

    await store.set(cooldown("private", Date.now() + 60_000));

    const info = await stat(storePath);
    expect(info.mode & 0o777).toBe(0o600);
  });

  it("leaves no temporary or lock files behind", async () => {
    const store = fileCooldownStore({ path: storePath });

    await store.set(cooldown("one", Date.now() + 60_000));
    await store.set(cooldown("two", Date.now() + 120_000, "timeout"));
    await store.get("one");
    await store.list();

    await expect(readdir(directory)).resolves.toEqual(["cooldowns.json"]);
  });

  it("fails with a bounded timeout when another owner holds the lock", async () => {
    const store = fileCooldownStore({ path: storePath, lockTimeoutMs: 120 });
    const startedAt = Date.now();

    await withFileLock(storePath, 5_000, async () => {
      await expect(store.set(cooldown("contended", Date.now() + 60_000))).rejects.toThrow();
    });

    expect(Date.now() - startedAt).toBeLessThan(5_000);
  }, 10_000);

  it("does not remove a lock file replaced by another owner token", async () => {
    const resourcePath = join(directory, "resource.json");
    const replacement = JSON.stringify({
      pid: process.pid,
      owner: "replacement-owner",
      token: "replacement-owner",
    });
    let lockPath: string | undefined;

    await withFileLock(resourcePath, 2_000, async () => {
      const entries = await readdir(directory);
      const lockName = entries.find((name) => name !== "resource.json");
      expect(lockName).toBeDefined();
      lockPath = join(directory, lockName as string);

      await rm(lockPath, { force: true });
      await writeFile(lockPath, replacement, { mode: 0o600 });
    });

    expect(lockPath).toBeDefined();
    await expect(readFile(lockPath as string, "utf8")).resolves.toBe(replacement);
  });

  it("surfaces non-ENOENT filesystem failures instead of treating them as a miss", async () => {
    const directoryAsStorePath = join(directory, "store-is-a-directory");
    await mkdir(directoryAsStorePath);

    const brokenStore = fileCooldownStore({ path: directoryAsStorePath });
    const missingStore = fileCooldownStore({ path: join(directory, "missing.json") });

    await expect(brokenStore.get("key")).rejects.toThrow();
    await expect(brokenStore.set(cooldown("key", Date.now() + 60_000))).rejects.toThrow();

    await expect(missingStore.get("key")).resolves.toBeUndefined();
  });

  it("defaults to XDG_CACHE_HOME", async () => {
    const cacheHome = join(directory, "cache-home");
    const ignoredHome = join(directory, "ignored-home");
    const entry = cooldown("xdg", Date.now() + 60_000);

    await withEnv(
      { XDG_CACHE_HOME: cacheHome, HOME: ignoredHome, USERPROFILE: ignoredHome },
      async () => {
        const store = fileCooldownStore();
        await store.set(entry);
      },
    );

    const expectedPath = join(cacheHome, "kerf", "cooldowns.json");
    const snapshot = await readSnapshot(expectedPath);
    expect(snapshot.cooldowns).toEqual([entry]);
  });

  it("falls back to the home cache directory when XDG_CACHE_HOME is unset", async () => {
    const home = join(directory, "home");
    const entry = cooldown("home", Date.now() + 60_000);

    await withEnv({ XDG_CACHE_HOME: undefined, HOME: home, USERPROFILE: home }, async () => {
      const store = fileCooldownStore();
      await store.set(entry);
    });

    const expectedPath = join(home, ".cache", "kerf", "cooldowns.json");
    const snapshot = await readSnapshot(expectedPath);
    expect(snapshot.cooldowns).toEqual([entry]);
  });

  it("falls back to the home cache directory when XDG_CACHE_HOME is empty", async () => {
    const home = join(directory, "empty-home");
    const entry = cooldown("empty-home", Date.now() + 60_000);

    await withEnv({ XDG_CACHE_HOME: "", HOME: home, USERPROFILE: home }, async () => {
      const store = fileCooldownStore();
      await store.set(entry);
    });

    const expectedPath = join(home, ".cache", "kerf", "cooldowns.json");
    const snapshot = await readSnapshot(expectedPath);
    expect(snapshot.cooldowns).toEqual([entry]);
  });

  it("treats non-object JSON and unsupported snapshot versions as empty state", async () => {
    const store = fileCooldownStore({ path: storePath });

    await writeFile(storePath, "null");
    await expect(store.list()).resolves.toEqual([]);

    await writeFile(
      storePath,
      JSON.stringify({
        version: 2,
        cooldowns: [cooldown("future", Date.now() + 60_000)],
      }),
    );
    await expect(store.get("future")).resolves.toBeUndefined();
    await expect(store.list()).resolves.toEqual([]);
  });

  it("does not break an ambiguous or corrupt lock file on contention", async () => {
    const lockPath = `${storePath}.lock`;
    await writeFile(lockPath, "corrupt-lock-owner", { mode: 0o600 });

    const store = fileCooldownStore({ path: storePath, lockTimeoutMs: 80 });
    await expect(store.set(cooldown("blocked", Date.now() + 60_000))).rejects.toThrow(/lock/i);
    await expect(readFile(lockPath, "utf8")).resolves.toBe("corrupt-lock-owner");
  });

  it("tolerates lock removal before the locked operation finishes", async () => {
    const resourcePath = join(directory, "vanishing-lock.json");

    const result = await withFileLock(resourcePath, 2_000, async () => {
      await rm(`${resourcePath}.lock`, { force: true });
      return "ok";
    });

    expect(result).toBe("ok");
  });

  it("reclaims a lock left behind by an exited process", async () => {
    const deadPid = await new Promise<number>((resolve, reject) => {
      const child = execFile(process.execPath, ["-e", ""], (error) => {
        if (error) {
          reject(error);
        } else if (typeof child.pid === "number") {
          resolve(child.pid);
        } else {
          reject(new Error("expected child pid"));
        }
      });
    });

    await writeFile(
      `${storePath}.lock`,
      JSON.stringify({ pid: deadPid, token: "dead-owner-token" }),
      { mode: 0o600 },
    );

    const store = fileCooldownStore({ path: storePath, lockTimeoutMs: 1_000 });
    const entry = cooldown("recovered", Date.now() + 60_000);
    await store.set(entry);

    await expect(store.get("recovered")).resolves.toEqual(entry);
    await expect(readdir(directory)).resolves.toEqual(["cooldowns.json"]);
  });

  it("does not unlink a pre-existing per-dead-lock reclaim guard and times out safely", async () => {
    const deadPid = await new Promise<number>((resolve, reject) => {
      const child = execFile(process.execPath, ["-e", ""], (error) => {
        if (error) {
          reject(error);
        } else if (typeof child.pid === "number") {
          resolve(child.pid);
        } else {
          reject(new Error("expected child pid"));
        }
      });
    });

    const lockPath = `${storePath}.lock`;
    const deadOwnerToken = "dead-owner-token";
    const deadLockPayload = JSON.stringify({ pid: deadPid, token: deadOwnerToken });
    await writeFile(lockPath, deadLockPayload, { mode: 0o600 });

    const lockStats = await lstat(lockPath, { bigint: true });
    const guardHash = createHash("sha256")
      .update(`${lockStats.dev}:${lockStats.ino}:${deadPid}:${deadOwnerToken}`)
      .digest("hex")
      .slice(0, 16);
    const guardPath = `${lockPath}.reclaim.${guardHash}`;
    const foreignGuardPayload = JSON.stringify({ pid: deadPid, token: "foreign-reclaimer" });
    await writeFile(guardPath, foreignGuardPayload, { mode: 0o600 });

    const startedAt = performance.now();
    await expect(withFileLock(storePath, 80, async () => "unexpected")).rejects.toThrow(
      /Timed out waiting for file lock after 80ms/,
    );
    expect(performance.now() - startedAt).toBeLessThan(2_000);

    await expect(readFile(guardPath, "utf8")).resolves.toBe(foreignGuardPayload);
    await expect(readFile(lockPath, "utf8")).resolves.toBe(deadLockPayload);
    expect((await readdir(directory)).sort()).toEqual([
      "cooldowns.json.lock",
      `cooldowns.json.lock.reclaim.${guardHash}`,
    ]);
  });

  it("enforces the monotonic deadline before retrying after sleep and handles timeoutMs: 0", async () => {
    const resourcePath = join(directory, "deadline-lock.json");
    const lockPath = `${resourcePath}.lock`;

    await expect(withFileLock(resourcePath, 0, async () => "immediate")).resolves.toBe("immediate");

    await writeFile(lockPath, JSON.stringify({ pid: process.pid, token: "live-owner" }), {
      mode: 0o600,
    });

    const immediateOp = vi.fn(async () => "unexpected");
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      await expect(withFileLock(resourcePath, 0, immediateOp)).rejects.toThrow(
        /Timed out waiting for file lock after 0ms/,
      );
      expect(immediateOp).not.toHaveBeenCalled();
      expect(setTimeoutSpy).not.toHaveBeenCalled();
    } finally {
      setTimeoutSpy.mockRestore();
    }

    let now = 1_000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
    const sleepSpy = vi.spyOn(globalThis, "setTimeout").mockImplementationOnce(((
      callback: () => void,
    ) => {
      now = 1_050;
      void rm(lockPath, { force: true }).then(() => {
        callback();
      });
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
    const contendedOp = vi.fn(async () => "late-acquire");

    try {
      await expect(withFileLock(resourcePath, 25, contendedOp)).rejects.toThrow(
        /Timed out waiting for file lock after 25ms/,
      );
      expect(contendedOp).not.toHaveBeenCalled();
    } finally {
      sleepSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it("fails safely with a bounded timeout when a directory occupies the lock path", async () => {
    const lockPath = `${storePath}.lock`;
    await mkdir(lockPath);

    const store = fileCooldownStore({ path: storePath, lockTimeoutMs: 80 });
    const startedAt = performance.now();

    await expect(store.set(cooldown("blocked-by-dir", Date.now() + 60_000))).rejects.toThrow(
      /Timed out waiting for file lock after 80ms/,
    );
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    expect((await lstat(lockPath)).isDirectory()).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "fails safely with a bounded timeout without following or unlinking a symlink at the lock path",
    async () => {
      const deadPid = await new Promise<number>((resolve, reject) => {
        const child = execFile(process.execPath, ["-e", ""], (error) => {
          if (error) {
            reject(error);
          } else if (typeof child.pid === "number") {
            resolve(child.pid);
          } else {
            reject(new Error("expected child pid"));
          }
        });
      });

      const targetPath = join(directory, "dead-owner-target.json");
      const targetPayload = JSON.stringify({ pid: deadPid, token: "dead-owner-token" });
      await writeFile(targetPath, targetPayload, { mode: 0o600 });

      const lockPath = `${storePath}.lock`;
      await symlink(targetPath, lockPath);

      const store = fileCooldownStore({ path: storePath, lockTimeoutMs: 80 });
      const startedAt = performance.now();

      await expect(
        store.set(cooldown("blocked-by-symlink", Date.now() + 60_000)),
      ).rejects.toThrow(/Timed out waiting for file lock after 80ms/);
      expect(performance.now() - startedAt).toBeLessThan(2_000);
      expect((await lstat(lockPath)).isSymbolicLink()).toBe(true);
      await expect(readFile(targetPath, "utf8")).resolves.toBe(targetPayload);
    },
  );
});
