import type { CustomProviderConfig } from "../types.js";

export function custom(config: Omit<CustomProviderConfig, "kind">): CustomProviderConfig {
  return {
    ...config,
    kind: "custom",
  };
}
