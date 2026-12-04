import { isNonResponseFormatCapabilityError, KerfError } from "../errors.js";
import { cancellable, checkDeadline } from "../router/deadline.js";
import type { Deadline } from "../router/deadline.js";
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
    deadline: Deadline,
  ) => Promise<StructuredCompletion<T>>,
) => Promise<StructuredCompletion<T>>;

async function validateOutput<T>(
  schema: StructuredSchema<T>,
  text: string,
  route: Route,
  deadline: Deadline,
  callerSignal?: AbortSignal,
): Promise<T> {
  checkDeadline(deadline, callerSignal, route);
  let parsed: unknown;
  try {
    parsed = extractJson(text);
  } catch {
    checkDeadline(deadline, callerSignal, route);
    throw new KerfError("invalid_output", { route });
  }
  checkDeadline(deadline, callerSignal, route);
  try {
    const value = await cancellable(async () => {
      checkDeadline(deadline, callerSignal, route);
      return await schema.validate(parsed);
    }, deadline.signal);
    checkDeadline(deadline, callerSignal, route);
    return value;
  } catch {
    checkDeadline(deadline, callerSignal, route);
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
  return execute(async (route, attempt, deadline) => {
    const key = JSON.stringify([route.provider, route.model]);
    for (const mode of modes) {
      if (memo.get(key)?.has(mode) ?? false) continue;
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
        if (
          mode === "prompt" ||
          !(error instanceof KerfError) ||
          error.code !== "unsupported_capability" ||
          isNonResponseFormatCapabilityError(error)
        ) {
          throw error;
        }
        let unsupported = memo.get(key);
        if (!unsupported) {
          unsupported = new Set();
          memo.set(key, unsupported);
        }
        unsupported.add(mode);
        continue;
      }
      const value = await validateOutput(schema, completion.text, completion.route, deadline, request.signal);
      return { completion, mode, value };
    }
    throw new KerfError("unsupported_capability", { route });
  });
}
