import { KerfError } from "../errors.js";
import { extractJson } from "./json.js";
import type { Completion, CompletionRequest, Route, StructuredCompletion, StructuredMode, StructuredRequest } from "../types.js";

const MODES: readonly StructuredMode[] = ["json_schema", "json_object", "prompt"];
export type StructuredCapabilityMemo = Map<string, Set<StructuredMode>>;
export type StructuredRouteExecutor = (
  execute: (route: Route, attempt: (request: CompletionRequest) => Promise<Completion>) => Promise<{ completion: Completion; mode: StructuredMode }>,
) => Promise<{ completion: Completion; mode: StructuredMode }>;

export async function completeStructured<T>(
  request: StructuredRequest<T>,
  execute: StructuredRouteExecutor,
  memo: StructuredCapabilityMemo,
): Promise<StructuredCompletion<T>> {
  const { schema, modes = MODES, ...base } = request;
  if (!modes.length || modes.some(mode => !MODES.includes(mode))) throw new KerfError("invalid_request");
  const { completion, mode } = await execute(async (route, attempt) => {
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
      try {
        return { completion: await attempt(prepared), mode };
      } catch (error) {
        if (!(error instanceof KerfError) || error.code !== "unsupported_capability") throw error;
        unsupported.add(mode);
      }
    }
    throw new KerfError("unsupported_capability", { route });
  });
  try {
    return { completion, mode, value: await schema.validate(extractJson(completion.text)) };
  } catch {
    throw new KerfError("invalid_output", { route: completion.route });
  }
}
