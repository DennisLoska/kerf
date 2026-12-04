import { describe, expect, it } from "vitest";

import { createToolCallAssembler } from "../../src/streams/assemble-tools.js";
import { KerfError } from "../../src/errors.js";
import type { StreamEvent, ToolCall } from "../../src/types.js";

function delta(index: number, fields: Partial<Extract<StreamEvent, { type: "tool-call-delta" }>> = {}) {
  return { type: "tool-call-delta", index, ...fields } as Extract<StreamEvent, { type: "tool-call-delta" }>;
}

describe("createToolCallAssembler", () => {
  it("assembles interleaved calls independently and sorts by numeric index", () => {
    const assembler = createToolCallAssembler();
    assembler.push(delta(10, { id: "ten", name: "we", argumentsDelta: "{\"a\":" }));
    assembler.push(delta(2, { id: "two", name: "look", argumentsDelta: "[]" }));
    assembler.push(delta(10, { name: "ather", argumentsDelta: "1}" }));
    expect(assembler.finish()).toEqual([
      { id: "two", name: "look", arguments: "[]" },
      { id: "ten", name: "weather", arguments: "{\"a\":1}" },
    ] satisfies ToolCall[]);
  });

  it("retains repeated or omitted ids, concatenates fragments, and defaults missing arguments", () => {
    const assembler = createToolCallAssembler();
    assembler.push(delta(0, { id: "call-0", name: "get_", argumentsDelta: " {\"x\"" }));
    assembler.push(delta(0, { id: "call-0", name: "value", argumentsDelta: ": 1 }" }));
    assembler.push(delta(1, { id: "call-1", name: "empty" }));
    assembler.push(delta(1, { name: "_args" }));
    expect(assembler.finish()).toEqual([
      { id: "call-0", name: "get_value", arguments: " {\"x\": 1 }" },
      { id: "call-1", name: "empty_args", arguments: "" },
    ]);
  });

  it.each([
    { index: 0, name: "tool", argumentsDelta: "{}" },
    { index: 0, id: "id", argumentsDelta: "{}" },
    { index: 0, id: "id", name: "", argumentsDelta: "{}" },
    { index: -1, id: "id", name: "tool", argumentsDelta: "{}" },
    { index: 1.5, id: "id", name: "tool", argumentsDelta: "{}" },
  ] as const)("rejects invalid or incomplete call %j", (part) => {
    const assembler = createToolCallAssembler();
    assembler.push(delta(part.index, part));
    expect(() => assembler.finish()).toThrowError(KerfError);
    try {
      assembler.finish();
    } catch (error) {
      expect(error).toBeInstanceOf(KerfError);
      expect((error as KerfError).code).toBe("invalid_output");
    }
  });

  it("preserves arguments verbatim without parsing or mutation", () => {
    const source = " { not json; `leave me` } ";
    const assembler = createToolCallAssembler();
    assembler.push(delta(0, { id: "raw", name: "raw_tool", argumentsDelta: source }));
    expect(assembler.finish()[0]?.arguments).toBe(source);
  });

  it("returns an empty array when no deltas were pushed", () => {
    const assembler = createToolCallAssembler();
    expect(assembler.finish()).toEqual([]);
  });

  it("accepts id arriving on a subsequent delta for the same index", () => {
    const assembler = createToolCallAssembler();
    assembler.push(delta(0, { name: "search" }));
    assembler.push(delta(0, { id: "call-late", argumentsDelta: '{"q":"kerf"}' }));
    expect(assembler.finish()).toEqual([
      { id: "call-late", name: "search", arguments: '{"q":"kerf"}' },
    ]);
  });

  it("rejects conflicting non-empty ids for the same index", () => {
    const assembler = createToolCallAssembler();
    assembler.push(delta(0, { id: "call-1", name: "tool", argumentsDelta: "{}" }));
    assembler.push(delta(0, { id: "call-2" }));
    let thrown: unknown;
    try {
      assembler.finish();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(KerfError);
    expect((thrown as KerfError).code).toBe("invalid_output");
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "rejects non-finite index %s",
    (badIndex) => {
      const assembler = createToolCallAssembler();
      assembler.push(delta(badIndex, { id: "id", name: "tool" }));
      let thrown: unknown;
      try {
        assembler.finish();
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(KerfError);
      expect((thrown as KerfError).code).toBe("invalid_output");
    },
  );

  it("rejects duplicate tool-call ids across distinct indexes", () => {
    const assembler = createToolCallAssembler();
    assembler.push(delta(0, { id: "call-dup", name: "first", argumentsDelta: "{}" }));
    assembler.push(delta(1, { id: "call-dup", name: "second", argumentsDelta: "{}" }));
    let thrown: unknown;
    try {
      assembler.finish();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(KerfError);
    expect((thrown as KerfError).code).toBe("invalid_output");
  });
});
