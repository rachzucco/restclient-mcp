// `# @expect <jsonpath> <op> <value>` lines: checks on a block's JSON response
// body. The same rules as the MCP server's mcp-server/src/expectations.js.

import { JSONPath } from 'jsonpath-plus';

export const ExpectLineRegex = /^\s*(?:#|\/{2})\s*@expect\s+(.*?)\s*$/;
const ExpectRegex = /^(\S+)\s*(==|!=|>=|<=|>|<)\s*(.*?)\s*$/;

export interface ExpectationResult {
    expect: string;
    actual: unknown;
    pass: boolean;
}

function parseLiteral(raw: string): unknown {
    if (raw === 'true') {
        return true;
    }
    if (raw === 'false') {
        return false;
    }
    if (raw === 'null') {
        return null;
    }
    const quoted = /^(['"])(.*)\1$/.exec(raw);
    if (quoted) {
        return quoted[2];
    }
    if (raw !== '' && Number.isFinite(Number(raw))) {
        return Number(raw);
    }
    return raw;
}

function asNumber(value: unknown): number | undefined {
    if (typeof value === 'number') {
        return value;
    }
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
        return Number(value);
    }
    return undefined;
}

function same(actual: unknown, expected: unknown): boolean {
    return actual === expected || (actual !== null && expected !== null && String(actual) === String(expected));
}

function compare(actual: unknown, op: string, expected: unknown): boolean {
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
    switch (op) {
        case '==': return same(actual, expected);
        case '!=': return !same(actual, expected);
        default: return false;
    }
}

export function evaluateExpectations(lines: string[], body: string): ExpectationResult[] {
    let json: unknown;
    let parseError: string | undefined;
    try {
        json = JSON.parse(body);
    } catch {
        parseError = 'response body is not JSON';
    }
    return lines.map(line => {
        const match = ExpectRegex.exec(line.trim());
        if (!match) {
            return { expect: line, actual: 'cannot parse: use <jsonpath> <op> <value>', pass: false };
        }
        if (parseError) {
            return { expect: line, actual: parseError, pass: false };
        }
        let actual: unknown;
        try {
            const found = JSONPath({ path: match[1], json: json as object, wrap: true }) as unknown[];
            actual = found.length === 0 ? undefined : found[0];
        } catch (err) {
            return { expect: line, actual: `bad JSONPath: ${(err as Error).message}`, pass: false };
        }
        if (actual === undefined) {
            return { expect: line, actual: '(nothing at that path)', pass: false };
        }
        return { expect: line, actual, pass: compare(actual, match[2], parseLiteral(match[3])) };
    });
}
