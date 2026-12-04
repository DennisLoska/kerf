import { matchesModel } from "../config.js";
import type { NormalizedRouterConfig } from "../config.js";
import { KerfError, ModelNotAllowedError } from "../errors.js";
import type { RequestOptions, Route } from "../types.js";

export interface RouteSelection {
  routes: readonly Route[];
  pinned: boolean;
}

export function selectRoutes(config: NormalizedRouterConfig, request: RequestOptions): RouteSelection {
  const providers = new Map(config.providers.map(provider => [provider.id, provider]));
  const ladder = config.ladder.map(provider => ({ provider, model: providers.get(provider)!.defaultModel }));
  let route: Route;
  if (request.provider !== undefined) {
    const provider = providers.get(request.provider);
    if (!provider) throw new KerfError("route_unresolved");
    const prefix = provider.id + "/";
    const model = request.model ?? provider.defaultModel;
    route = { provider: provider.id, model: request.model?.startsWith(prefix) ? model.slice(prefix.length) : model };
  } else if (request.model !== undefined) {
    const model = request.model;
    const prefixed = config.providers.filter(provider => model.startsWith(provider.id + "/"));
    const owners = prefixed.length > 0 ? prefixed : config.ladder.map(id => providers.get(id)!).filter(provider =>
      provider.defaultModel === model || provider.models?.some(entry => entry.id === model) ||
      (provider.allow !== undefined && matchesModel(model, provider.allow)));
    if (owners.length !== 1) throw new KerfError("route_unresolved");
    const owner = owners[0]!;
    route = { provider: owner.id, model: prefixed.length ? model.slice(owner.id.length + 1) : model };
  } else if (request.fallback === false) {
    return { routes: [ladder[0]!], pinned: true };
  } else {
    return { routes: ladder, pinned: false };
  }
  if (!route.model) throw new KerfError("route_unresolved");
  if (!matchesModel(route.model, providers.get(route.provider)!.allow)) throw new ModelNotAllowedError(route);
  return {
    pinned: request.fallback !== true,
    routes: request.fallback ? [route, ...ladder.filter(candidate => candidate.provider !== route.provider)] : [route],
  };
}
