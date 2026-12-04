import { providerId } from "../config.js";
import { KerfError } from "../errors.js";
import type { OpenCodeGoConfig, Protocol } from "../types.js";

export const DEFAULT_OPENCODE_GO_OPENAI_BASE_URL = "https://opencode.ai/inference/go/openai/v1";
export const DEFAULT_OPENCODE_GO_ANTHROPIC_BASE_URL =
  "https://opencode.ai/inference/go/anthropic/v1";

/** Kerf release identified to OpenCode Go; keep in sync with package.json. */
export const KERF_VERSION = "0.1.1";
/** Default client identification sent to OpenCode Go unless the caller sets user-agent. */
export const KERF_USER_AGENT = `Kerf/${KERF_VERSION}`;

function stripProviderPrefix(model: string, id: string): string {
  const idPrefix = `${id}/`;
  if (model.startsWith(idPrefix)) {
    return model.slice(idPrefix.length);
  }
  if (id !== "opencode-go" && model.startsWith("opencode-go/")) {
    return model.slice("opencode-go/".length);
  }
  return model;
}

function lookupExplicitProtocol(
  protocols: Readonly<Record<string, Protocol>> | undefined,
  model: string,
  bareModel: string,
  id: string,
): Protocol | undefined {
  if (protocols === undefined) {
    return undefined;
  }

  const candidates = [model, bareModel, `${id}/${bareModel}`, `opencode-go/${bareModel}`];
  for (const key of candidates) {
    if (Object.hasOwn(protocols, key)) {
      return protocols[key];
    }
  }

  return undefined;
}

function lookupCatalogProtocol(
  models: OpenCodeGoConfig["models"],
  model: string,
  bareModel: string,
  id: string,
): Protocol | undefined {
  if (models === undefined) {
    return undefined;
  }

  const match =
    models.find((entry) => entry.id === model && entry.protocol !== undefined) ??
    models.find(
      (entry) => stripProviderPrefix(entry.id, id) === bareModel && entry.protocol !== undefined,
    );
  return match?.protocol;
}

export function opencodeGo(config: Omit<OpenCodeGoConfig, "kind">): OpenCodeGoConfig {
  return {
    ...config,
    kind: "opencode-go",
  };
}

export function resolveOpenCodeProtocol(config: OpenCodeGoConfig, model: string): Protocol {
  const id = providerId(config);
  const bareModel = stripProviderPrefix(model, id);

  const explicit = lookupExplicitProtocol(config.protocols, model, bareModel, id);
  if (explicit !== undefined) {
    return explicit;
  }

  const fromCatalog = lookupCatalogProtocol(config.models, model, bareModel, id);
  if (fromCatalog !== undefined) {
    return fromCatalog;
  }

  if (config.strictProtocols === true) {
    throw new KerfError("configuration");
  }

  if (bareModel.startsWith("claude-") || bareModel.includes("/claude-")) {
    return "anthropic-messages";
  }

  return "openai-chat";
}
