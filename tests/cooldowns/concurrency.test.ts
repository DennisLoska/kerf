import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Cooldown } from "../../src/types.js";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const tscBinPath = join(repoRoot, "node_modules", "typescript", "bin", "tsc");
const workerPath = fileURLToPath(new URL("../fixtures/cooldown-worker.mjs", import.meta.url));
const distCooldownFiles = [
  join(repoRoot, "dist", "cooldowns", "file.js"),
  join(repoRoot, "dist", "cooldowns", "lock.js"),
];
const sourceCooldownFiles = [
  join(repoRoot, "src", "cooldowns", "file.ts"),
  join(repoRoot, "src", "cooldowns", "lock.ts"),
];

async function isDistStale(): Promise<boolean> {
  try {
    const [distStats, sourceStats] = await Promise.all([
      Promise.all(distCooldownFiles.map((filePath) => stat(filePath))),
      Promise.all(sourceCooldownFiles.map((filePath) => stat(filePath))),
    ]);
    const oldestDistMtimeMs = Math.min(...distStats.map((entry) => entry.mtimeMs));
    const newestSourceMtimeMs = Math.max(...sourceStats.map((entry) => entry.mtimeMs));
    return oldestDistMtimeMs < newestSourceMtimeMs;
  } catch {
    return true;
  }
}

function buildDist(): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [tscBinPath, "-p", "tsconfig.build.json"],
      { cwd: repoRoot, timeout: 60_000 },
      (error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      },
    );
  });
}

beforeAll(async () => {
  if (await isDistStale()) {
    await buildDist();
  }
}, 60_000);

interface CooldownSnapshot {
  version: number;
  cooldowns: Cooldown[];
}

let directory: string;
let storePath: string;

function cooldown(
  key: string,
  until: number,
  reason: Cooldown["reason"] = "rate_limited",
): Cooldown {
  return { key, provider: "opencode-go", until, reason };
}

function runWorker(path: string, entry: Cooldown): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [workerPath, path, JSON.stringify(entry)],
      { timeout: 30_000 },
      (error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      },
    );
  });
}

function getExitedPid(): Promise<number> {
  return new Promise((resolve, reject) => {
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
}

async function readSnapshot(path: string): Promise<CooldownSnapshot> {
  return JSON.parse(await readFile(path, "utf8")) as CooldownSnapshot;
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "kerf-cooldowns-concurrency-"));
  storePath = join(directory, "cooldowns.json");
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("file cooldown store across processes", () => {
  it(
    "merges six concurrent writers with distinct keys",
    async () => {
      const base = Date.now();
      const entries = Array.from({ length: 6 }, (_unused, index) =>
        cooldown(`key-${index}`, base + 60_000 + index * 1_000, "rate_limited"),
      );

      await Promise.all(entries.map((entry) => runWorker(storePath, entry)));

      const snapshot = await readSnapshot(storePath);
      expect(snapshot.version).toBe(1);
      expect(snapshot.cooldowns).toHaveLength(6);
      expect(new Set(snapshot.cooldowns.map((entry) => entry.key))).toEqual(
        new Set(entries.map((entry) => entry.key)),
      );
      await expect(readdir(directory)).resolves.toEqual(["cooldowns.json"]);
    },
    30_000,
  );

  it(
    "keeps the greatest expiry when six processes contend on one key",
    async () => {
      const base = Date.now() + 60_000;
      const entries = Array.from({ length: 6 }, (_unused, index) =>
        cooldown("shared-key", base + index * 1_000, index % 2 === 0 ? "rate_limited" : "timeout"),
      );
      const greatest = Math.max(...entries.map((entry) => entry.until));

      await Promise.all(entries.map((entry) => runWorker(storePath, entry)));

      const snapshot = await readSnapshot(storePath);
      expect(snapshot.version).toBe(1);
      expect(snapshot.cooldowns).toHaveLength(1);
      expect(snapshot.cooldowns[0]!.key).toBe("shared-key");
      expect(snapshot.cooldowns[0]!.until).toBe(greatest);
      await expect(readdir(directory)).resolves.toEqual(["cooldowns.json"]);
    },
    30_000,
  );

  it(
    "reclaims a pre-existing dead-PID lock cleanly across six concurrent writers",
    async () => {
      const deadPid = await getExitedPid();
      await writeFile(
        `${storePath}.lock`,
        JSON.stringify({ pid: deadPid, token: "dead-owner-token" }),
        { mode: 0o600 },
      );

      const base = Date.now();
      const entries = Array.from({ length: 6 }, (_unused, index) =>
        cooldown(`reclaimed-key-${index}`, base + 60_000 + index * 1_000, "rate_limited"),
      );

      await Promise.all(entries.map((entry) => runWorker(storePath, entry)));

      const snapshot = await readSnapshot(storePath);
      expect(snapshot.version).toBe(1);
      expect(snapshot.cooldowns).toHaveLength(6);
      expect(new Set(snapshot.cooldowns.map((entry) => entry.key))).toEqual(
        new Set(entries.map((entry) => entry.key)),
      );
      await expect(readdir(directory)).resolves.toEqual(["cooldowns.json"]);
    },
    30_000,
  );
});
