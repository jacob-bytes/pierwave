import assert from "node:assert/strict";
import test from "node:test";
import { parseJsonConfig } from "./json.ts";

const identity = (key) => key;

test("JSON syntax errors keep the original line number after leading blank lines", () => {
  const text = '\n\n{\n  "a": }\n';
  const result = parseJsonConfig(text, identity);
  assert.equal(result.ok, false);
  assert.equal(result.issue.line, 4, result.issue.message);
});

test("JSON syntax errors keep the original column after leading whitespace", () => {
  const text = '   {\n  "a" 1\n}';
  const result = parseJsonConfig(text, identity);
  assert.equal(result.ok, false);
  assert.equal(result.issue.line, 2, result.issue.message);
  assert.equal(result.issue.column, 7, result.issue.message);
});

test("valid JSON with leading and trailing whitespace still parses", () => {
  const result = parseJsonConfig('\n  {"a": 1}\n', identity);
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { a: 1 });
});
