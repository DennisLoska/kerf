import { snapshotConfig } from "./config.js";
import type {
  CooldownStore,
  ProviderConfig,
  ProviderId,
  Router,
  RouterBuilder,
  RouterConfig,
  RouterHooks,
  RoutingPolicy,
} from "./types.js";

export function createBuilder(create: (config: RouterConfig) => Router): RouterBuilder {
  const providers: ProviderConfig[] = [];
  let fallbackOrder: ProviderId[] | undefined;
  let routingPolicy: Partial<RoutingPolicy> | undefined;
  let cooldownStore: CooldownStore | undefined;
  let timeoutMs: number | undefined;
  let sharedHeaders: HeadersInit | undefined;
  let routerHooks: RouterHooks | undefined;

  const builder: RouterBuilder = {
    use(provider: ProviderConfig): RouterBuilder {
      const [snapshot] = snapshotConfig({ providers: [provider] }).providers;
      if (snapshot !== undefined) {
        providers.push(snapshot);
      }
      return builder;
    },

    fallback(...ids: ProviderId[]): RouterBuilder {
      fallbackOrder = [...ids];
      return builder;
    },

    policy(policy: Partial<RoutingPolicy>): RouterBuilder {
      if (routingPolicy === undefined) {
        routingPolicy = {
          ...policy,
          ...(policy.fallbackOn !== undefined ? { fallbackOn: [...policy.fallbackOn] } : {}),
          ...(policy.cooldownOn !== undefined ? { cooldownOn: [...policy.cooldownOn] } : {}),
          ...(policy.retry !== undefined ? { retry: { ...policy.retry } } : {}),
        };
      } else {
        routingPolicy = {
          ...routingPolicy,
          ...policy,
          ...(policy.fallbackOn !== undefined ? { fallbackOn: [...policy.fallbackOn] } : {}),
          ...(policy.cooldownOn !== undefined ? { cooldownOn: [...policy.cooldownOn] } : {}),
          ...(policy.retry !== undefined
            ? { retry: { ...routingPolicy.retry, ...policy.retry } }
            : {}),
        };
      }
      return builder;
    },

    cooldowns(store: CooldownStore): RouterBuilder {
      cooldownStore = store;
      return builder;
    },

    timeout(ms: number): RouterBuilder {
      timeoutMs = ms;
      return builder;
    },

    headers(headers: HeadersInit): RouterBuilder {
      sharedHeaders = snapshotConfig({ providers: [], headers }).headers;
      return builder;
    },

    hooks(hooks: RouterHooks): RouterBuilder {
      routerHooks = hooks;
      return builder;
    },

    build(): Router {
      const draft: RouterConfig = {
        providers,
      };

      if (fallbackOrder !== undefined) {
        draft.fallback = fallbackOrder;
      }
      if (routingPolicy !== undefined) {
        draft.policy = routingPolicy;
      }
      if (cooldownStore !== undefined) {
        draft.cooldowns = cooldownStore;
      }
      if (timeoutMs !== undefined) {
        draft.timeoutMs = timeoutMs;
      }
      if (sharedHeaders !== undefined) {
        draft.headers = sharedHeaders;
      }
      if (routerHooks !== undefined) {
        draft.hooks = routerHooks;
      }

      return create(snapshotConfig(draft));
    },
  };

  return builder;
}
