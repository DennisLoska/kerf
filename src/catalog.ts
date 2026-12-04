import { matchesModel } from "./config.js";
import { resolveOpenCodeProtocol } from "./providers/index.js";
import type { RuntimeProvider } from "./providers/index.js";
import { cancellable, checkDeadline, createAttemptDeadline, requestDeadline } from "./router/deadline.js";
import type { Catalog, CatalogOptions, ModelDefinition } from "./types.js";

export async function buildCatalog(providers: readonly RuntimeProvider[], options: CatalogOptions = {}): Promise<Catalog> {
  const deadline = requestDeadline(options.timeoutMs ?? 30_000, options.signal);
  try {
    checkDeadline(deadline, options.signal);
    const models = await Promise.all(providers.filter(provider => options.provider === undefined || provider.id === options.provider).map(async provider => {
      const entries = new Map<string, ModelDefinition>();
      if (options.refresh) {
        const attempt = createAttemptDeadline(deadline, provider.config.timeoutMs);
        try {
          const discovered = await cancellable(async () => {
            if (!await provider.isConfigured()) return [];
            const transport = await provider.transportFor({ provider: provider.id, model: provider.config.defaultModel });
            if (attempt.signal.aborted || attempt.remainingMs() <= 0) return [];
            return await transport.listModels?.({ signal: attempt.signal }) ?? [];
          }, attempt.signal);
          checkDeadline(deadline, options.signal);
          if (!attempt.signal.aborted && attempt.remainingMs() > 0) {
            for (const model of discovered) {
              if (provider.config.kind === "opencode-go") {
                let protocol = model.protocol;
                try {
                  protocol = resolveOpenCodeProtocol(provider.config, model.id);
                } catch {
                  // Preserve transport's reported protocol when strictProtocols rejects an unmapped model.
                }
                entries.set(model.id, protocol !== undefined ? { ...model, protocol } : model);
              } else {
                entries.set(model.id, model);
              }
            }
          }
        } catch {
          checkDeadline(deadline, options.signal);
        } finally {
          attempt.dispose();
        }
      }
      const defaultModel = provider.config.defaultModel;
      if (!entries.has(defaultModel)) entries.set(defaultModel, { id: defaultModel });
      for (const model of provider.config.models ?? []) {
        const discovered = entries.get(model.id);
        entries.set(model.id, { ...discovered, ...model, ...(discovered?.capabilities || model.capabilities ? { capabilities: { ...discovered?.capabilities, ...model.capabilities } } : {}) });
      }
      return [...entries.values()].map(model => ({
        ...model,
        ...(model.capabilities ? { capabilities: { ...model.capabilities } } : {}),
        provider: provider.id,
        allowed: matchesModel(model.id, provider.config.allow),
      }));
    }));
    checkDeadline(deadline, options.signal);
    return { models: models.flat() };
  } finally {
    deadline.dispose();
  }
}
