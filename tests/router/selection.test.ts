import { describe, expect, it } from "vitest";

import { normalizeConfig } from "../../src/config.js";
import type { NormalizedRouterConfig } from "../../src/config.js";
import { KerfError, ModelNotAllowedError } from "../../src/errors.js";
import { custom } from "../../src/providers/custom.js";
import { selectRoutes } from "../../src/router/selection.js";
import type {
  ModelDefinition,
  ModelMatcher,
  ProviderConfig,
  ProviderId,
} from "../../src/types.js";
import { fakeTransport } from "../helpers/fake-transport.js";

interface ProviderOptions {
  readonly defaultModel?: string;
  readonly allow?: readonly ModelMatcher[];
  readonly models?: readonly ModelDefinition[];
}

function provider(id: string, options: ProviderOptions = {}): ProviderConfig {
  return custom({
    id,
    defaultModel: options.defaultModel ?? `${id}-default`,
    transport: fakeTransport(),
    ...(options.allow !== undefined ? { allow: options.allow } : {}),
    ...(options.models !== undefined ? { models: options.models } : {}),
  });
}

function build(
  providers: readonly ProviderConfig[],
  fallback?: readonly ProviderId[],
): NormalizedRouterConfig {
  return normalizeConfig(fallback === undefined ? { providers } : { providers, fallback });
}

function expectRouteUnresolved(run: () => unknown): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(KerfError);
    expect((error as KerfError).code).toBe("route_unresolved");
    return;
  }

  throw new Error("expected route selection to throw route_unresolved");
}

describe("selectRoutes", () => {
  it("follows the configured ladder defaults when there is no override", () => {
    const config = build([provider("alpha"), provider("beta")]);

    const selection = selectRoutes(config, {});

    expect(selection.pinned).toBe(false);
    expect(selection.routes).toEqual([
      { provider: "alpha", model: "alpha-default" },
      { provider: "beta", model: "beta-default" },
    ]);
  });

  it("pins only the first ladder route when fallback is false with no override", () => {
    const config = build([provider("alpha"), provider("beta")], ["beta", "alpha"]);

    const selection = selectRoutes(config, { fallback: false });

    expect(selection.pinned).toBe(true);
    expect(selection.routes).toEqual([{ provider: "beta", model: "beta-default" }]);
  });

  it("selects a provider's default model for a provider-only override", () => {
    const config = build([provider("alpha"), provider("beta")]);

    const selection = selectRoutes(config, { provider: "beta" });

    expect(selection.pinned).toBe(true);
    expect(selection.routes).toEqual([{ provider: "beta", model: "beta-default" }]);
  });

  it("selects the exact route for an explicit provider and model override", () => {
    const config = build([provider("alpha"), provider("beta")]);

    const selection = selectRoutes(config, { provider: "beta", model: "beta-special" });

    expect(selection.pinned).toBe(true);
    expect(selection.routes).toEqual([{ provider: "beta", model: "beta-special" }]);
  });

  it("normalizes a matching provider/model prefix without stripping unrelated namespaces", () => {
    const config = build([provider("proxy", { allow: ["proxy-default", "meta/llama-3"] })]);

    const prefixed = selectRoutes(config, { model: "proxy/meta/llama-3" });
    expect(prefixed.routes).toEqual([{ provider: "proxy", model: "meta/llama-3" }]);

    const namespaced = selectRoutes(config, { model: "meta/llama-3" });
    expect(namespaced.routes).toEqual([{ provider: "proxy", model: "meta/llama-3" }]);
  });

  it("tries an explicit override first and then the remaining ladder defaults with fallback true", () => {
    const config = build([provider("alpha"), provider("beta"), provider("gamma")]);

    const selection = selectRoutes(
      config,
      { provider: "alpha", model: "alpha-alt", fallback: true },
    );

    expect(selection.pinned).toBe(false);
    expect(selection.routes).toEqual([
      { provider: "alpha", model: "alpha-alt" },
      { provider: "beta", model: "beta-default" },
      { provider: "gamma", model: "gamma-default" },
    ]);
  });

  it("pins an explicit override when fallback is not requested", () => {
    const config = build([provider("alpha"), provider("beta")]);

    const selection = selectRoutes(config, { provider: "alpha", model: "alpha-alt" });

    expect(selection.pinned).toBe(true);
    expect(selection.routes).toEqual([{ provider: "alpha", model: "alpha-alt" }]);
  });

  it("resolves a model-only override uniquely across catalog and default models", () => {
    const config = build([
      provider("alpha", { models: [{ id: "shared-model" }] }),
      provider("beta", { models: [{ id: "beta-model" }] }),
    ]);

    const fromCatalog = selectRoutes(config, { model: "shared-model" });
    expect(fromCatalog.pinned).toBe(true);
    expect(fromCatalog.routes).toEqual([{ provider: "alpha", model: "shared-model" }]);

    const fromDefault = selectRoutes(config, { model: "beta-default" });
    expect(fromDefault.routes).toEqual([{ provider: "beta", model: "beta-default" }]);
  });

  it("resolves a model-only override through an explicit allowlist", () => {
    const config = build([
      provider("alpha", { allow: ["alpha-*"] }),
      provider("gamma", { allow: ["gamma-*"] }),
    ]);

    const selection = selectRoutes(config, { model: "gamma-turbo" });

    expect(selection.routes).toEqual([{ provider: "gamma", model: "gamma-turbo" }]);
  });

  it("rejects a model-only override that matches multiple providers ambiguously", () => {
    const config = build([
      provider("alpha", { defaultModel: "same-model" }),
      provider("beta", { defaultModel: "same-model" }),
    ]);

    expectRouteUnresolved(() => selectRoutes(config, { model: "same-model" }));
  });

  it("rejects a model-only override that matches no provider", () => {
    const config = build([provider("alpha"), provider("beta")]);

    expectRouteUnresolved(() => selectRoutes(config, { model: "mystery-model" }));
  });

  it("does not treat a missing allowlist as ownership of an unknown model", () => {
    const config = build([provider("alpha")]);

    expectRouteUnresolved(() => selectRoutes(config, { model: "alpha-unknown" }));
  });

  it("rejects a disallowed model before any transport call", () => {
    const transport = fakeTransport();
    const config = build([
      custom({
        id: "alpha",
        defaultModel: "alpha-default",
        allow: ["alpha-*"],
        transport,
      }),
    ]);

    expect(() => selectRoutes(config, { provider: "alpha", model: "beta-model" })).toThrow(
      ModelNotAllowedError,
    );

    expect(transport.completionRequests).toHaveLength(0);
    expect(transport.streamRequests).toHaveLength(0);
    expect(transport.requests).toHaveLength(0);
  });

  it("rejects an unknown provider", () => {
    const config = build([provider("alpha")]);

    expectRouteUnresolved(() => selectRoutes(config, { provider: "ghost" }));
    expectRouteUnresolved(() => selectRoutes(config, { provider: "ghost", model: "ghost-model" }));
  });
});
