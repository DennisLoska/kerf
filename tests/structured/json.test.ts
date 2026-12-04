import { describe, expect, it } from "vitest";

import { extractJson } from "../../src/structured/json.js";
import { KerfError } from "../../src/errors.js";

describe("extractJson", () => {
  it.each([
    ['{"a":1}', { a: 1 }],
    ["[1,2]", [1, 2]],
    ['"hello"', "hello"],
    ["42", 42],
    ["true", true],
    ["false", false],
    ["null", null],
  ])("parses raw JSON value %s", (input, expected) => {
    expect(extractJson(input)).toEqual(expected);
  });

  it("accepts leading and trailing whitespace", () => {
    expect(extractJson(" \n\t{\"ok\": true}\r\n ")).toEqual({ ok: true });
  });

  it.each([
    ['```json\n{"ok":true}\n```', { ok: true }],
    ['```JSON\n[1,2]\n```', [1, 2]],
    ['```\n"plain"\n```', "plain"],
    ['```json\r\n{"line":"crlf"}\r\n```', { line: "crlf" }],
  ])("extracts a single Markdown JSON fence", (input, expected) => {
    expect(extractJson(input)).toEqual(expected);
  });

  it("parses braces and backticks inside JSON strings", () => {
    expect(extractJson('{"value":"brace } { and `ticks`"}')).toEqual({
      value: "brace } { and `ticks`",
    });
  });

  it.each([
    "{ invalid json",
    "",
    " \n\t ",
    '```json\n{"one":1}\n```\n```json\n{"two":2}\n```',
    '{"one":1}\n{"two":2}',
    "Here is the result: {\"ok\":true}",
    '{"ok":true} and some trailing prose',
    "{a: 1}",
  ])("rejects malformed or ambiguous payload %j without leaking it", (input) => {
    let thrown: unknown;
    try {
      extractJson(input);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(KerfError);
    expect((thrown as KerfError).code).toBe("invalid_output");
    if (input.length > 0) {
      expect((thrown as Error).message).not.toContain(input);
      expect(JSON.stringify((thrown as KerfError).toJSON())).not.toContain(input);
    }
  });

  it("extracts fenced JSON with surrounding blank lines inside the fence", () => {
    expect(extractJson('  ```json  \n\n  {"nested": [1, 2]}  \n\n```  ')).toEqual({
      nested: [1, 2],
    });
  });

  it.each([
    ['  ```json\n  {"ok":true}\n  ```', { ok: true }],
    ['   ```json\n   {"ok":true}\n   ```', { ok: true }],
    ['\t```json\n\t{"ok":true}\n\t```', { ok: true }],
    ['```json\r\n{"ok":true}\r\n  ```', { ok: true }],
  ])("extracts fenced JSON with indented closing fence %j", (input, expected) => {
    expect(extractJson(input)).toEqual(expected);
  });

  it.each([
    '```javascript\n{"ok":true}\n```',
    "```json\n```",
    'before\n```json\n{"ok":true}\n```',
    '```json\n{"ok":true}\n```\nafter',
    '  ```json\n  {"ok":true}\n  ``` trailing',
    '  ```json\n  {"ok":true}\n  prose ```',
  ])("rejects invalid fence format %j", (input) => {
    let thrown: unknown;
    try {
      extractJson(input);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(KerfError);
    expect((thrown as KerfError).code).toBe("invalid_output");
    expect((thrown as Error).message).not.toContain(input);
  });
});
