// `# @expect <jsonpath> <op> <value>` lines: assertions on a block's JSON
// response body (a SQL block's rows, or an HTTP response). A block with a
// failed expectation is reported as not ok, with what was expected and what
// was found.
//
//   # @expect $[0].quantity == 150
//   # @expect $.length == 4
//   # @expect $[2].is_deleted == true
//   # @expect $[0].email != null
//
// Operators: == != > >= < <=. The value is a number, true, false, null, a
// "quoted" or 'quoted' string, or a bare word (a string). Numbers compare as
// numbers, so "150.00000000" (Postgres numeric) == 150 holds.

import { JSONPath } from 'jsonpath-plus';

const EXPECT_REGEX = /^(\S+)\s*(==|!=|>=|<=|>|<)\s*(.*?)\s*$/;

export function parseExpectation(line) {
  const match = EXPECT_REGEX.exec(line.trim());
  if (!match) return undefined;
  return { path: match[1], op: match[2], raw: match[3], expected: parseLiteral(match[3]) };
}

function parseLiteral(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null') return null;
  const quoted = /^(['"])(.*)\1$/.exec(raw);
  if (quoted) return quoted[2];
  if (raw !== '' && Number.isFinite(Number(raw))) return Number(raw);
  return raw;
}

function asNumber(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function compare(actual, op, expected) {
  const a = asNumber(actual);
  const e = asNumber(expected);
  if (a !== undefined && e !== undefined) {
    switch (op) {
      case '==': return a === e;
      case '!=': return a !== e;
      case '>': return a > e;
      case '>=': return a >= e;
      case '<': return a < e;
      case '<=': return a <= e;
    }
  }
  const normalized = actual === undefined ? undefined : actual;
  switch (op) {
    case '==': return normalized === expected || (normalized !== null && expected !== null && String(normalized) === String(expected));
    case '!=': return !(normalized === expected || (normalized !== null && expected !== null && normalized !== undefined && String(normalized) === String(expected)));
    default: return false; // ordering needs two numbers
  }
}

/**
 * Checks each expectation line (already variable-substituted) against the
 * response body. Returns [{ expect, actual, pass }]; a line that doesn't
 * parse, or a body that isn't JSON, fails with the reason as `actual`.
 */
export function evaluateExpectations(lines, body) {
  if (!lines || lines.length === 0) return [];
  let json;
  let parseError;
  try {
    json = typeof body === 'string' ? JSON.parse(body) : body;
  } catch {
    parseError = 'response body is not JSON';
  }
  return lines.map((line) => {
    const parsed = parseExpectation(line);
    if (!parsed) return { expect: line, actual: 'cannot parse: use <jsonpath> <op> <value>', pass: false };
    if (parseError) return { expect: line, actual: parseError, pass: false };
    let actual;
    try {
      const found = JSONPath({ path: parsed.path, json, wrap: true });
      actual = found.length === 0 ? undefined : found[0];
    } catch (err) {
      return { expect: line, actual: `bad JSONPath: ${err.message}`, pass: false };
    }
    return { expect: line, actual: actual === undefined ? '(nothing at that path)' : actual, pass: actual !== undefined && compare(actual, parsed.op, parsed.expected) };
  });
}
