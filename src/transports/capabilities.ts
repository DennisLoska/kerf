import type { ModelCapabilities } from "../types.js";

export interface ChatCapabilities {
  tokenField: "max_tokens" | "max_completion_tokens";
  temperature: boolean;
  promptCacheKey: boolean;
}

const REASONING_MODEL_RE = /^(?:gpt-6|o[134])(?:$|[.-])/;

function isReasoningModel(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  const slashIndex = normalized.lastIndexOf("/");
  const bareModel = slashIndex === -1 ? normalized : normalized.slice(slashIndex + 1);
  return REASONING_MODEL_RE.test(bareModel);
}

export function chatCapabilities(
  model: string,
  configured?: ModelCapabilities,
): ChatCapabilities {
  const reasoning = isReasoningModel(model);

  return {
    tokenField: reasoning ? "max_completion_tokens" : "max_tokens",
    temperature: configured?.temperature ?? !reasoning,
    promptCacheKey: configured?.promptCacheKey ?? true,
  };
}
