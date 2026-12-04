import type { AnthropicConfig } from "../types.js";

export const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com/v1";

export function anthropic(config: Omit<AnthropicConfig, "kind">): AnthropicConfig {
  return {
    ...config,
    kind: "anthropic",
  };
}
