import { createBuilder } from "./builder.js";
import { createRouter } from "./router/router.js";
import type { Router, RouterBuilder, RouterConfig } from "./types.js";

export function kerf(): RouterBuilder;
export function kerf(config: RouterConfig): Router;
export function kerf(config?: RouterConfig): RouterBuilder | Router {
  return config === undefined ? createBuilder(createRouter) : createRouter(config);
}

export { createRouter };
export { opencodeGo, openai, anthropic, openaiCompatible, lmstudio, custom } from "./providers/index.js";
export { memoryCooldownStore, fileCooldownStore } from "./cooldowns/index.js";
export type { FileCooldownStoreOptions } from "./cooldowns/index.js";
export { KerfError, ModelNotAllowedError, RoutesExhaustedError } from "./errors.js";
export type { KerfErrorOptions } from "./errors.js";
export type * from "./types.js";
