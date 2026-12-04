import { KerfError } from "../errors.js";
import type { StreamEvent, ToolCall } from "../types.js";

export type ToolCallDelta = Extract<StreamEvent, { type: "tool-call-delta" }>;

export interface ToolCallAssembler {
  push(delta: ToolCallDelta): void;
  finish(): readonly ToolCall[];
}

interface PendingToolCall {
  id: string;
  name: string;
  arguments: string;
}

export function createToolCallAssembler(): ToolCallAssembler {
  const entries = new Map<number, PendingToolCall>();
  let invalid = false;

  return {
    push(delta: ToolCallDelta): void {
      if (!Number.isInteger(delta.index) || delta.index < 0) {
        invalid = true;
        return;
      }

      const index = delta.index === 0 ? 0 : delta.index;
      let entry = entries.get(index);
      if (entry === undefined) {
        entry = { id: "", name: "", arguments: "" };
        entries.set(index, entry);
      }

      if (delta.id !== undefined && delta.id.length > 0) {
        if (entry.id.length === 0) {
          entry.id = delta.id;
        } else if (entry.id !== delta.id) {
          invalid = true;
        }
      }

      if (delta.name !== undefined) {
        entry.name += delta.name;
      }

      if (delta.argumentsDelta !== undefined) {
        entry.arguments += delta.argumentsDelta;
      }
    },

    finish(): readonly ToolCall[] {
      if (invalid) {
        throw new KerfError("invalid_output");
      }

      const sorted = [...entries.entries()].sort(([a], [b]) => a - b);
      const seenIds = new Set<string>();
      const result: ToolCall[] = [];

      for (const [, entry] of sorted) {
        if (entry.id.trim().length === 0 || entry.name.trim().length === 0) {
          throw new KerfError("invalid_output");
        }

        if (seenIds.has(entry.id)) {
          throw new KerfError("invalid_output");
        }
        seenIds.add(entry.id);

        result.push({
          id: entry.id,
          name: entry.name,
          arguments: entry.arguments,
        });
      }

      return result;
    },
  };
}
