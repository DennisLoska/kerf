import type { CompatibleConfig } from "../types.js";

export const DEFAULT_LMSTUDIO_BASE_URL = "http://127.0.0.1:1234/v1";

export function openaiCompatible(config: Omit<CompatibleConfig, "kind">): CompatibleConfig {
  return {
    ...config,
    kind: "openai-compatible",
  };
}

export function lmstudio(
  config: Omit<CompatibleConfig, "kind" | "baseURL"> & { baseURL?: string },
): CompatibleConfig {
  return {
    ...config,
    kind: "openai-compatible",
    id: config.id ?? "lmstudio",
    baseURL: config.baseURL ?? DEFAULT_LMSTUDIO_BASE_URL,
  };
}
