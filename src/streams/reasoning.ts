import type { StreamEvent } from "../types.js";

const OPEN_TAG = "<think>";
const CLOSE_TAG = "</think>";

export type ReasoningEvent = Extract<
  StreamEvent,
  {
    type: "text-delta" | "reasoning-delta" | "reasoning-activity";
  }
>;

export interface ReasoningFilter {
  pushText(chunk: string): readonly ReasoningEvent[];
  pushReasoning(chunk: string): readonly ReasoningEvent[];
  endReasoning(): readonly ReasoningEvent[];
  finish(): readonly ReasoningEvent[];
}

function trailingPrefixLength(text: string, start: number, target: string): number {
  const remaining = text.length - start;
  const maxLen = Math.min(remaining, target.length - 1);

  for (let len = maxLen; len > 0; len -= 1) {
    if (text.endsWith(target.slice(0, len))) {
      return len;
    }
  }

  return 0;
}

export function createReasoningFilter(
  mode: "preserve" | "strip",
): ReasoningFilter {
  let inThink = false;
  let dedicatedActive = false;
  let activityEmitted = false;
  let pending = "";

  function syncActivity(events: ReasoningEvent[]): void {
    const nextActive = inThink || dedicatedActive;
    if (nextActive !== activityEmitted) {
      activityEmitted = nextActive;
      events.push({ type: "reasoning-activity", active: nextActive });
    }
  }

  return {
    pushText(chunk: string): readonly ReasoningEvent[] {
      if (chunk.length === 0) {
        return [];
      }

      if (mode === "preserve") {
        return [{ type: "text-delta", text: chunk }];
      }

      const events: ReasoningEvent[] = [];
      const data = pending + chunk;
      pending = "";

      let pos = 0;
      while (pos < data.length) {
        if (!inThink) {
          const openIdx = data.indexOf(OPEN_TAG, pos);
          if (openIdx !== -1) {
            if (openIdx > pos) {
              events.push({ type: "text-delta", text: data.slice(pos, openIdx) });
            }
            inThink = true;
            syncActivity(events);
            pos = openIdx + OPEN_TAG.length;
            continue;
          }

          const keep = trailingPrefixLength(data, pos, OPEN_TAG);
          const emitEnd = data.length - keep;
          if (emitEnd > pos) {
            events.push({ type: "text-delta", text: data.slice(pos, emitEnd) });
          }
          pending = keep > 0 ? data.slice(emitEnd) : "";
          break;
        }

        const closeIdx = data.indexOf(CLOSE_TAG, pos);
        if (closeIdx !== -1) {
          inThink = false;
          syncActivity(events);
          pos = closeIdx + CLOSE_TAG.length;
          continue;
        }

        const keep = trailingPrefixLength(data, pos, CLOSE_TAG);
        pending = keep > 0 ? data.slice(data.length - keep) : "";
        break;
      }

      return events;
    },

    pushReasoning(chunk: string): readonly ReasoningEvent[] {
      if (chunk.length === 0) {
        return [];
      }

      const events: ReasoningEvent[] = [];
      dedicatedActive = true;
      syncActivity(events);

      if (mode === "preserve") {
        events.push({ type: "reasoning-delta", text: chunk });
      }

      return events;
    },

    endReasoning(): readonly ReasoningEvent[] {
      if (!dedicatedActive) {
        return [];
      }

      const events: ReasoningEvent[] = [];
      dedicatedActive = false;
      syncActivity(events);
      return events;
    },

    finish(): readonly ReasoningEvent[] {
      const events: ReasoningEvent[] = [];

      if (mode === "strip") {
        if (!inThink && pending.length > 0) {
          events.push({ type: "text-delta", text: pending });
        }
        pending = "";
        inThink = false;
      }

      dedicatedActive = false;
      syncActivity(events);

      return events;
    },
  };
}
