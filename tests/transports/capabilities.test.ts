import { describe, expect, it } from "vitest";

import { chatCapabilities } from "../../src/transports/capabilities.js";

describe("chatCapabilities", () => {
  it.each(["gpt-6-luna", "gpt-6.2-sol", "o1", "o1-mini", "o3", "o3-mini", "o4-mini"])(
    "uses reasoning token limits and omits temperature for %s",
    (model) => {
      const capabilities = chatCapabilities(model);
      expect(capabilities.tokenField).toBe("max_completion_tokens");
      expect(capabilities.temperature).toBe(false);
    },
  );

  it.each(["gpt-4.1", "deepseek-v4.1-flash", "qwen3"])(
    "uses ordinary token limits and keeps temperature for %s",
    (model) => {
      const capabilities = chatCapabilities(model);
      expect(capabilities.tokenField).toBe("max_tokens");
      expect(capabilities.temperature).toBe(true);
    },
  );

  it.each(["my-o1-clone", "not-gpt-6", "proxy-o3"])(
    "does not match the unrelated model name %s",
    (model) => {
      const capabilities = chatCapabilities(model);
      expect(capabilities.tokenField).toBe("max_tokens");
      expect(capabilities.temperature).toBe(true);
    },
  );

  it("lets explicit capabilities override inferred temperature for reasoning models", () => {
    const capabilities = chatCapabilities("gpt-6-luna", { temperature: true });
    expect(capabilities.tokenField).toBe("max_completion_tokens");
    expect(capabilities.temperature).toBe(true);
  });

  it("lets explicit capabilities override inferred temperature and cache support", () => {
    const capabilities = chatCapabilities("gpt-4.1", {
      temperature: false,
      promptCacheKey: false,
    });
    expect(capabilities.tokenField).toBe("max_tokens");
    expect(capabilities.temperature).toBe(false);
    expect(capabilities.promptCacheKey).toBe(false);
  });
});
