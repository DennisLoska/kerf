import type { RuntimeProvider } from "./providers/index.js";
import { cancellable, checkDeadline, createAttemptDeadline, requestDeadline } from "./router/deadline.js";
import type { CooldownStore, ProviderStatus, RouterStatus, StatusOptions } from "./types.js";

export async function buildStatus(providers: readonly RuntimeProvider[], cooldowns: CooldownStore, options: StatusOptions = {}): Promise<RouterStatus> {
  const deadline = requestDeadline(options.timeoutMs ?? 30_000, options.signal);
  try {
    checkDeadline(deadline, options.signal);
    const active = await cancellable(() => cooldowns.list(), deadline.signal);
    const statuses = await Promise.all(providers.map(async provider => {
      const configured = await cancellable(() => provider.isConfigured(), deadline.signal);
      let health: ProviderStatus["health"] = "unknown";
      if (configured && options.probe) {
        const attempt = createAttemptDeadline(deadline, provider.config.timeoutMs);
        try {
          const probed = await cancellable(async () => {
            const transport = await provider.transportFor({ provider: provider.id, model: provider.config.defaultModel });
            attempt.signal.throwIfAborted();
            if (attempt.remainingMs() <= 0) return "unreachable";
            return await transport.probe?.({ signal: attempt.signal }) ?? "unknown";
          }, attempt.signal);
          checkDeadline(deadline, options.signal);
          health = attempt.signal.aborted || attempt.remainingMs() <= 0 ? "unreachable" : probed;
        } catch {
          checkDeadline(deadline, options.signal);
          health = "unreachable";
        } finally {
          attempt.dispose();
        }
      }
      return { provider: provider.id, configured, defaultModel: provider.config.defaultModel, health,
        cooldowns: active.filter(entry => entry.provider === provider.id && entry.until > Date.now()).map(entry => ({ ...entry })) };
    }));
    checkDeadline(deadline, options.signal);
    return { providers: statuses };
  } catch (error) {
    checkDeadline(deadline, options.signal);
    throw error;
  } finally {
    deadline.dispose();
  }
}
