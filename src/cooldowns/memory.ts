import type { Cooldown, CooldownStore } from "../types.js";

function cloneCooldown(cooldown: Cooldown): Cooldown {
  return {
    key: cooldown.key,
    provider: cooldown.provider,
    until: cooldown.until,
    reason: cooldown.reason,
  };
}

function isLive(until: number, now: number): boolean {
  return Number.isFinite(until) && until > now;
}

export function memoryCooldownStore(): CooldownStore {
  const entries = new Map<string, Cooldown>();

  return {
    async get(key: string): Promise<Cooldown | undefined> {
      const entry = entries.get(key);
      if (!entry) {
        return undefined;
      }

      if (!isLive(entry.until, Date.now())) {
        entries.delete(key);
        return undefined;
      }

      return cloneCooldown(entry);
    },

    async set(cooldown: Cooldown): Promise<void> {
      const now = Date.now();
      const existing = entries.get(cooldown.key);

      if (existing && !isLive(existing.until, now)) {
        entries.delete(cooldown.key);
      }

      const liveExisting = entries.get(cooldown.key);
      if (!isLive(cooldown.until, now)) {
        return;
      }

      if (liveExisting && liveExisting.until >= cooldown.until) {
        return;
      }

      entries.set(cooldown.key, cloneCooldown(cooldown));
    },

    async list(): Promise<readonly Cooldown[]> {
      const now = Date.now();
      const active: Cooldown[] = [];

      for (const [key, entry] of entries) {
        if (!isLive(entry.until, now)) {
          entries.delete(key);
          continue;
        }
        active.push(cloneCooldown(entry));
      }

      return active;
    },
  };
}
