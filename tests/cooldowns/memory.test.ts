import { describe, expect, it, vi } from "vitest";

import * as cooldownFactories from "../../src/cooldowns/index.js";
import { fileCooldownStore } from "../../src/cooldowns/file.js";
import { memoryCooldownStore } from "../../src/cooldowns/memory.js";
import type { Cooldown } from "../../src/types.js";

function cooldown(key: string, until: number, reason: Cooldown["reason"] = "rate_limited"): Cooldown {
  return { key, provider: "opencode-go", until, reason };
}

describe("memoryCooldownStore", () => {
  it("returns undefined for a missing key", async () => {
    const store = memoryCooldownStore();

    await expect(store.get("missing")).resolves.toBeUndefined();
    await expect(store.list()).resolves.toEqual([]);
  });

  it("round-trips a cooldown through set and get", async () => {
    const store = memoryCooldownStore();
    const entry = cooldown("subscription", Date.now() + 60_000);

    await store.set(entry);

    await expect(store.get("subscription")).resolves.toEqual(entry);
    await expect(store.list()).resolves.toEqual([entry]);
  });

  it("does not overwrite a longer expiry with a shorter one", async () => {
    const store = memoryCooldownStore();
    const now = Date.now();

    await store.set(cooldown("subscription", now + 60_000, "rate_limited"));
    await store.set(cooldown("subscription", now + 1_000, "provider_unavailable"));

    await expect(store.get("subscription")).resolves.toEqual(
      cooldown("subscription", now + 60_000, "rate_limited"),
    );
  });

  it("replaces an entry when the expiry is extended", async () => {
    const store = memoryCooldownStore();
    const now = Date.now();

    await store.set(cooldown("subscription", now + 1_000, "rate_limited"));
    await store.set(cooldown("subscription", now + 120_000, "timeout"));

    await expect(store.get("subscription")).resolves.toEqual(
      cooldown("subscription", now + 120_000, "timeout"),
    );
  });

  it("omits expired entries from get and list", async () => {
    const store = memoryCooldownStore();
    const now = Date.now();

    await store.set(cooldown("expired", now - 1_000, "rate_limited"));
    await store.set(cooldown("still-valid", now + 60_000, "timeout"));

    await expect(store.get("expired")).resolves.toBeUndefined();
    await expect(store.list()).resolves.toEqual([cooldown("still-valid", now + 60_000, "timeout")]);
  });

  it("keeps the live expiry when a shorter expired entry arrives", async () => {
    const store = memoryCooldownStore();
    const now = Date.now();

    await store.set(cooldown("key", now + 60_000, "rate_limited"));
    await store.set(cooldown("key", now - 1_000, "timeout"));

    await expect(store.get("key")).resolves.toEqual(cooldown("key", now + 60_000, "rate_limited"));
  });

  it("returns defensive copies that cannot mutate stored state", async () => {
    const store = memoryCooldownStore();
    const original = cooldown("key", Date.now() + 60_000);
    const input: Cooldown = { ...original };

    await store.set(input);
    input.until = 0;
    input.reason = "timeout";
    input.provider = "mutated";

    await expect(store.get("key")).resolves.toEqual(original);

    const fetched = await store.get("key");
    expect(fetched).toBeDefined();
    fetched!.until = 0;
    fetched!.reason = "timeout";

    await expect(store.get("key")).resolves.toEqual(original);

    const listed = await store.list();
    expect(listed).toHaveLength(1);
    listed[0]!.until = 0;

    await expect(store.get("key")).resolves.toEqual(original);
  });

  it("prunes previously stored entries once their expiry passes", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-04T10:00:00.000Z"));
      const store = memoryCooldownStore();
      const now = Date.now();

      await store.set(cooldown("for-get", now + 1_000));
      await store.set(cooldown("for-list", now + 1_000));
      await store.set(cooldown("for-set", now + 1_000));
      await store.set(cooldown("long-lived", now + 60_000));

      vi.advanceTimersByTime(2_000);

      await expect(store.get("for-get")).resolves.toBeUndefined();
      await expect(store.list()).resolves.toEqual([cooldown("long-lived", now + 60_000)]);

      const renewed = cooldown("for-set", Date.now() + 5_000, "timeout");
      await store.set(renewed);
      await expect(store.get("for-set")).resolves.toEqual(renewed);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("cooldowns index", () => {
  it("re-exports both store factories", () => {
    expect(cooldownFactories.memoryCooldownStore).toBe(memoryCooldownStore);
    expect(cooldownFactories.fileCooldownStore).toBe(fileCooldownStore);
  });
});
