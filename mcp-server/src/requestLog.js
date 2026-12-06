// Logs every request and SQL block the server runs, so a run can be followed
// and debugged from the log alone. Off unless REST_CLIENT_MCP_LOG is set:
//
//   REST_CLIENT_MCP_LOG=summary   one line per block: name, method, url or
//                                 first SQL line, status, duration, ok, failed
//                                 expectations
//   REST_CLIENT_MCP_LOG=verbose   adds the request (headers, body, SQL text
//                                 and bind values) and the response (headers,
//                                 body or rows, error)
//   REST_CLIENT_MCP_LOG_FILE=path append the lines to this file instead of
//                                 stderr (one JSON object per line)
//   REST_CLIENT_MCP_LOG_MAX_BODY  characters kept of each body (default 20000)
//
// Never stdout: that is the MCP stdio protocol channel. Credentials are
// replaced with "[redacted]": the Authorization, Cookie, Set-Cookie and
// X-CSRF-Token headers, and JSON keys that name a password, token or secret.

import fs from 'node:fs';

const LEVELS = new Set(['off', 'summary', 'verbose']);
const SECRET_HEADERS = new Set(['authorization', 'cookie', 'set-cookie', 'x-csrf-token', 'proxy-authorization']);
const SECRET_KEY = /pass(word)?|token|secret|api[_-]?key/i;
const REDACTED = '[redacted]';

export function logLevel(env = process.env) {
  const level = (env.REST_CLIENT_MCP_LOG || 'off').toLowerCase();
  return LEVELS.has(level) ? level : 'off';
}

export function redactHeaders(headers) {
  return (headers || []).map(([k, v]) => [k, SECRET_HEADERS.has(String(k).toLowerCase()) ? REDACTED : v]);
}

function redactValue(value) {
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SECRET_KEY.test(k) ? REDACTED : redactValue(v)]));
  }
  return value;
}

/** A body for the log: JSON with secret keys redacted, cut to `max` characters. */
export function redactBody(body, max) {
  if (body === undefined || body === null) return undefined;
  let text = String(body);
  try {
    text = JSON.stringify(redactValue(JSON.parse(text)));
  } catch {
    // Not JSON: logged as sent or received.
  }
  return text.length > max ? `${text.slice(0, max)}… [${text.length - max} more characters]` : text;
}

/**
 * Builds the log line for one executed block, or undefined when logging is off.
 * `summary` is the block's result as the tool returns it.
 */
export function buildLogLine({ tool, resolved, sendResult, summary }, env = process.env) {
  const level = logLevel(env);
  if (level === 'off') return undefined;
  const isSql = resolved.method === 'SQL';
  const line = {
    event: isSql ? 'sql' : 'http',
    timestamp: new Date().toISOString(),
    tool,
    name: summary.name,
    method: resolved.method,
    url: isSql ? (resolved.body || '').split('\n')[0] : resolved.url,
    ok: summary.ok,
    status: sendResult.status,
    statusText: sendResult.statusText,
    durationMs: sendResult.durationMs,
  };
  if (summary.failedExpectations) line.failedExpectations = summary.failedExpectations;
  if (!sendResult.ok) line.error = sendResult.error;
  if (level !== 'verbose') return line;

  const max = Number(env.REST_CLIENT_MCP_LOG_MAX_BODY) > 0 ? Number(env.REST_CLIENT_MCP_LOG_MAX_BODY) : 20000;
  if (isSql) {
    line.request = { sql: resolved.body, values: resolved.values };
    if (sendResult.ok) line.response = { rows: redactBody(sendResult.body, max) };
  } else {
    line.request = { headers: Object.fromEntries(redactHeaders(resolved.headers)), body: redactBody(resolved.body, max) };
    if (sendResult.ok) {
      line.response = { headers: Object.fromEntries(redactHeaders(sendResult.headers)), body: redactBody(sendResult.body, max) };
    }
  }
  if (summary.warnings) line.warnings = summary.warnings;
  if (summary.expectations) line.expectations = summary.expectations;
  return line;
}

/** Writes the block's log line, if logging is on. A failed write never fails the request. */
export function logExchange(entry, env = process.env) {
  const line = buildLogLine(entry, env);
  if (!line) return;
  const text = `${JSON.stringify(line)}\n`;
  try {
    if (env.REST_CLIENT_MCP_LOG_FILE) fs.appendFileSync(env.REST_CLIENT_MCP_LOG_FILE, text);
    else process.stderr.write(text);
  } catch {
    // Logging must not break a run.
  }
}
