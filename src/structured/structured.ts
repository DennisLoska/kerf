import { KerfError } from "../errors.js";
import { extractJson } from "./json.js";
import type {
  Completion,
  CompletionRequest,
  Route,
  StructuredCompletion,
  StructuredMode,
  StructuredRequest,
  StructuredSchema,
} from "../types.js";

const MODES: readonly StructuredMode[] = ["json_schema", "json_object", "prompt"];
export type StructuredCapabilityMemo = Map<string, Set<StructuredMode>>;
export type StructuredRouteExecutor<T> = (
  execute: (
    route: Route,
    attempt: (request: CompletionRequest) => Promise<Completion>,
    deadlineSignal: AbortSignal,
  ) => Promise<StructuredCompletion<T>>,
) => Promise<StructuredCompletion<T>>;

function throwIfCancelled(route: Route, deadlineSignal: AbortSignal, callerSignal?: AbortSignal): void {
  if (callerSignal?.aborted) throw new KerfError("aborted", { route });
  if (deadlineSignal.aborted) throw new KerfError("timeout", { route });
}

async function validateOutput<T>(
  schema: StructuredSchema<T>,
  text: string,
  route: Route,
  deadlineSignal: AbortSignal,
  callerSignal?: AbortSignal,
): Promise<T> {
  throwIfCancelled(route, deadlineSignal, callerSignal);
  let parsed: unknown;
  try {
    parsed = extractJson(text);
  } catch {
    throw new KerfError("invalid_output", { route });
  }
  throwIfCancelled(route, deadlineSignal, callerSignal);
  try {
    const value = await new Promise<T>((resolve, reject) => {
      if (deadlineSignal.aborted) {
        reject(deadlineSignal.reason);
        return;
      }
      const cleanup = (): void => deadlineSignal.removeEventListener("abort", onAbort);
      const onAbort = (): void => {
        cleanup();
        reject(deadlineSignal.reason);
      };
      deadlineSignal.addEventListener("abort", onAbort, { once: true });
      Promise.resolve()
        .then(() => {
          if (deadlineSignal.aborted) throw deadlineSignal.reason;
          return schema.validate(parsed);
        })
        .then(
          result => {
            cleanup();
            resolve(result);
          },
          error => {
            cleanup();
            reject(error);
          },
        );
    });
    throwIfCancelled(route, deadlineSignal, callerSignal);
    return value;
  } catch {
    throwIfCancelled(route, deadlineSignal, callerSignal);
    throw new KerfError("invalid_output", { route });
  }
}

export async function completeStructured<T>(
  request: StructuredRequest<T>,
  execute: StructuredRouteExecutor<T>,
  memo: StructuredCapabilityMemo,
): Promise<StructuredCompletion<T>> {
  const { schema, modes = MODES, ...base } = request;
  if (!modes.length || modes.some(mode => !MODES.includes(mode))) throw new KerfError("invalid_request");
  return execute(async (route, attempt, deadlineSignal) => {
    const key = JSON.stringify([route.provider, route.model]);
    let unsupported = memo.get(key);
    if (!unsupported) {
      unsupported = new Set();
      memo.set(key, unsupported);
    }
    for (const mode of modes) {
      if (unsupported.has(mode)) continue;
      const prepared: CompletionRequest = mode === "json_schema"
        ? { ...base, responseFormat: { type: "json_schema", name: schema.name, schema: schema.jsonSchema } }
        : {
            ...base,
            messages: [...base.messages, { role: "user", content: "Return only valid JSON matching this schema: " + JSON.stringify(schema.jsonSchema) }],
            ...(mode === "json_object" ? { responseFormat: { type: "json_object" } } : {}),
          };
      let completion: Completion;
      try {
        completion = await attempt(prepared);
      } catch (error) {
        if (!(error instanceof KerfError) || error.code !== "unsupported_capability") throw error;
        unsupported.add(mode);
        continue;
      }
      const value = await validateOutput(schema, completion.text, completion.route, deadlineSignal, request.signal);
      return { completion, mode, value };
    }
    throw new KerfError("unsupported_capability", { route });
  });
}
