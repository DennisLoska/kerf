import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { OpenCodeGoConfig, ProviderConfig } from "../types.js";

const LOCAL_PLACEHOLDER_KEY = "local";

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveHomeDir(): string {
  const fromEnv =
    process.platform === "win32"
      ? process.env.USERPROFILE?.trim() || process.env.HOME?.trim()
      : process.env.HOME?.trim() || process.env.USERPROFILE?.trim();
  return fromEnv || homedir();
}

async function readOpenCodeGoAuthKey(config: OpenCodeGoConfig): Promise<string | undefined> {
  const authPath =
    nonEmpty(config.authFile) ??
    join(resolveHomeDir(), ".local", "share", "opencode", "auth.json");

  let raw: string;
  try {
    raw = await readFile(authPath, "utf8");
  } catch {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }

  if (!isRecord(parsed) || !Object.hasOwn(parsed, "opencode-go")) {
    return undefined;
  }

  const entry = parsed["opencode-go"];
  if (!isRecord(entry) || !Object.hasOwn(entry, "key")) {
    return undefined;
  }

  return nonEmpty(entry.key);
}

export async function resolveCredential(config: ProviderConfig): Promise<string | undefined> {
  switch (config.kind) {
    case "opencode-go": {
      const explicit = nonEmpty(config.apiKey);
      if (explicit !== undefined) {
        return explicit;
      }
      const fromEnv = nonEmpty(process.env.OPENCODE_API_KEY);
      if (fromEnv !== undefined) {
        return fromEnv;
      }
      return readOpenCodeGoAuthKey(config);
    }

    case "openai":
      return nonEmpty(config.apiKey) ?? nonEmpty(process.env.OPENAI_API_KEY);

    case "anthropic":
      return nonEmpty(config.apiKey) ?? nonEmpty(process.env.ANTHROPIC_API_KEY);

    case "openai-compatible":
      return nonEmpty(config.apiKey) ?? LOCAL_PLACEHOLDER_KEY;

    case "custom":
      return undefined;
  }
}
