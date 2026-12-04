import type { OpenAIConfig } from "../types.js";

export const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";

export function openai(config: Omit<OpenAIConfig, "kind">): OpenAIConfig {
  return {
    ...config,
    kind: "openai",
  };
}
