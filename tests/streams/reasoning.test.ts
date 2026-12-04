import { describe, expect, it } from "vitest";

import { createReasoningFilter } from "../../src/streams/reasoning.js";
import type { StreamEvent } from "../../src/types.js";

function collect(mode: "preserve" | "strip", chunks: readonly string[]): readonly StreamEvent[] {
  const filter = createReasoningFilter(mode);
  const events: StreamEvent[] = [];
  for (const chunk of chunks) events.push(...filter.pushText(chunk));
  events.push(...filter.finish());
  return events;
}

function text(events: readonly StreamEvent[]): string {
  return events.filter((event) => event.type === "text-delta").map((event) => event.text).join("");
}

function activity(events: readonly StreamEvent[]): boolean[] {
  return events.filter((event) => event.type === "reasoning-activity").map((event) => event.active);
}

describe("createReasoningFilter", () => {
  it.each(["strip", "preserve"] as const)("preserves ordinary text in %s mode", (mode) => {
    expect(text(collect(mode, ["ordinary ", "text"]))).toBe("ordinary text");
  });

  it("removes complete think blocks and signals activity in strip mode", () => {
    const events = collect("strip", ["before<think>hidden</think>after"]);
    expect(text(events)).toBe("beforeafter");
    expect(activity(events)).toEqual([true, false]);
  });

  it("handles every two-chunk boundary and character-at-a-time streaming", () => {
    const input = "before<think>hidden</think>after";
    for (let split = 0; split <= input.length; split += 1) {
      const events = collect("strip", [input.slice(0, split), input.slice(split)]);
      expect(text(events), `split at ${split}`).toBe("beforeafter");
      expect(activity(events), `split at ${split}`).toEqual([true, false]);
    }

    const events = collect("strip", [...input]);
    expect(text(events)).toBe("beforeafter");
    expect(activity(events)).toEqual([true, false]);
  });

  it("emits alternating activity for multiple blocks", () => {
    const events = collect("strip", ["a<think>x</think>b<think>y</think>c"]);
    expect(text(events)).toBe("abc");
    expect(activity(events)).toEqual([true, false, true, false]);
  });

  it("keeps dedicated reasoning out of text in strip mode", () => {
    const filter = createReasoningFilter("strip");
    const events: StreamEvent[] = [...filter.pushReasoning("private thought")];
    events.push(...filter.endReasoning(), ...filter.finish());
    expect(activity(events)).toEqual([true, false]);
    expect(events.filter((event) => event.type === "reasoning-delta")).toHaveLength(0);
    expect(events.filter((event) => event.type === "text-delta")).toHaveLength(0);
  });

  it("emits dedicated reasoning activity and deltas in preserve mode", () => {
    const filter = createReasoningFilter("preserve");
    const events: StreamEvent[] = [...filter.pushReasoning("private thought")];
    events.push(...filter.endReasoning(), ...filter.finish());
    expect(activity(events)).toEqual([true, false]);
    expect(events.filter((event) => event.type === "reasoning-delta").map((event) => event.text).join(""))
      .toBe("private thought");
    expect(events.filter((event) => event.type === "text-delta")).toHaveLength(0);
  });

  it("does not reveal an unterminated think block on finish in strip mode", () => {
    const events = collect("strip", ["before<think>secret"]);
    expect(text(events)).toBe("before");
    expect(text(events)).not.toContain("secret");
    expect(activity(events)).toEqual([true, false]);
  });

  it.each(["2 < 3", "hello <thi"])("flushes incomplete ordinary tag prefix %j", (input) => {
    expect(text(collect("strip", [input]))).toBe(input);
  });

  it("preserves inline think markup verbatim while emitting dedicated reasoning", () => {
    const filter = createReasoningFilter("preserve");
    const events: StreamEvent[] = [...filter.pushText("x<think>inline</think>y")];
    events.push(...filter.pushReasoning("dedicated"), ...filter.endReasoning(), ...filter.finish());
    expect(text(events)).toBe("x<think>inline</think>y");
    expect(events.filter((event) => event.type === "reasoning-delta").map((event) => event.text).join(""))
      .toBe("dedicated");
    expect(activity(events)).toEqual([true, false]);
  });

  it("does not reveal partial closing tag inside unterminated think block on finish", () => {
    const events = collect("strip", ["ok<think>secret</thi"]);
    expect(text(events)).toBe("ok");
    expect(activity(events)).toEqual([true, false]);
  });

  it("handles false-positive opening prefixes and double angle brackets across chunks", () => {
    expect(text(collect("strip", ["hello <thi", "ng"]))).toBe("hello <thing");
    const events = collect("strip", ["a <", "<think>hidden</think>b"]);
    expect(text(events)).toBe("a <b");
    expect(activity(events)).toEqual([true, false]);
  });

  it("handles empty chunks, empty think blocks, and idempotent finish", () => {
    const filter = createReasoningFilter("strip");
    const events: StreamEvent[] = [
      ...filter.pushText(""),
      ...filter.pushReasoning(""),
      ...filter.pushText("a<think></think>b"),
      ...filter.endReasoning(),
      ...filter.finish(),
      ...filter.finish(),
    ];
    expect(text(events)).toBe("ab");
    expect(activity(events)).toEqual([true, false]);
  });

  it("handles nested think blocks across every two-chunk split and character-at-a-time streaming", () => {
    const input = "before<think>outer<think>inner</think>still-hidden</think>after";
    for (let split = 0; split <= input.length; split += 1) {
      const events = collect("strip", [input.slice(0, split), input.slice(split)]);
      expect(text(events), `split at ${split}`).toBe("beforeafter");
      expect(activity(events), `split at ${split}`).toEqual([true, false]);
    }

    const events = collect("strip", [...input]);
    expect(text(events)).toBe("beforeafter");
    expect(activity(events)).toEqual([true, false]);
  });

  it("hides an unterminated outer nested think block across chunk boundaries", () => {
    const input = "before<think>outer<think>inner</think>still-hidden</thi";
    for (let split = 0; split <= input.length; split += 1) {
      const events = collect("strip", [input.slice(0, split), input.slice(split)]);
      expect(text(events), `split at ${split}`).toBe("before");
      expect(activity(events), `split at ${split}`).toEqual([true, false]);
    }

    const events = collect("strip", [...input]);
    expect(text(events)).toBe("before");
    expect(activity(events)).toEqual([true, false]);
  });
});
