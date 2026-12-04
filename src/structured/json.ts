import { KerfError } from "../errors.js";

const FENCE_OPEN_RE = /^```(?:json)?[ \t]*\r?\n/i;
const FENCE_CLOSE_RE = /\r?\n[ \t]*```$/;

function unwrapSingleFence(trimmed: string): string {
  if (!trimmed.startsWith("```")) {
    return trimmed;
  }

  const openMatch = FENCE_OPEN_RE.exec(trimmed);
  if (openMatch === null) {
    throw new KerfError("invalid_output");
  }

  const afterOpen = trimmed.slice(openMatch[0].length);
  const closeMatch = FENCE_CLOSE_RE.exec(afterOpen);
  if (closeMatch === null) {
    throw new KerfError("invalid_output");
  }

  return afterOpen.slice(0, closeMatch.index);
}

export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    throw new KerfError("invalid_output");
  }

  const candidate = unwrapSingleFence(trimmed);

  try {
    return JSON.parse(candidate) as unknown;
  } catch {
    throw new KerfError("invalid_output");
  }
}
