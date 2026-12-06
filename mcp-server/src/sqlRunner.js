// Runs the SQL blocks of a .http file: a block whose request line is `SQL`
// holds one PostgreSQL statement, and its rows come back as a JSON response
// body, so `{{name.response.body.$[0].column}}` chaining and `@expect`
// assertions work on them exactly as on an HTTP response.
//
// {{variables}} inside a SQL statement are never pasted into the SQL text:
// each occurrence becomes a bind parameter ($1, $2, ...) whose value is the
// resolved variable. A value can't change the statement, only fill it.

import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { substituteVariables } from './variableSubstitution.js';

const VARIABLE_REGEX = /\{\{(.+?)\}\}/g;
export const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function readDotenvValue(filePath, key) {
  if (!fs.existsSync(filePath)) return undefined;
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([\w.-]+)\s*=\s*(.*)$/.exec(line);
    if (!match || match[1] !== key) continue;
    const value = match[2].trim();
    const quoted = /^(['"])(.*)\1$/.exec(value);
    return quoted ? quoted[2] : value;
  }
  return undefined;
}

/**
 * The database a SQL block runs against, first found wins:
 * the `databaseUrl` variable (file variable, environment or tool input),
 * the REST_CLIENT_MCP_DATABASE_URL environment variable, then DATABASE_URL in
 * the workspace root's .env. Returns { url, source } or undefined.
 */
export function resolveDatabaseUrl({ variableValue, env = process.env, workspaceRoot } = {}) {
  if (variableValue && !variableValue.includes('{{')) return { url: variableValue, source: 'databaseUrl variable' };
  if (env.REST_CLIENT_MCP_DATABASE_URL) return { url: env.REST_CLIENT_MCP_DATABASE_URL, source: 'REST_CLIENT_MCP_DATABASE_URL' };
  if (workspaceRoot) {
    const fromDotenv = readDotenvValue(path.join(workspaceRoot, '.env'), 'DATABASE_URL');
    if (fromDotenv) return { url: fromDotenv, source: 'DATABASE_URL in the workspace .env' };
  }
  return undefined;
}

/** The host of a postgres URL, or undefined when it can't be parsed. */
export function databaseHost(databaseUrl) {
  try {
    return new URL(databaseUrl).hostname || undefined;
  } catch {
    return undefined;
  }
}

/**
 * SQL runs against this machine only, unless REST_CLIENT_MCP_ALLOW_REMOTE_SQL=1.
 * Returns an error message, or undefined when the URL may be used.
 */
export function checkDatabaseUrl(databaseUrl, env = process.env) {
  if (env.REST_CLIENT_MCP_ALLOW_REMOTE_SQL === '1') return undefined;
  const host = databaseHost(databaseUrl);
  if (!host) return 'The database URL could not be parsed.';
  if (!LOCAL_HOSTS.has(host)) {
    return `SQL blocks run against a local database only; this one is on '${host}'. Set REST_CLIENT_MCP_ALLOW_REMOTE_SQL=1 to allow it.`;
  }
  return undefined;
}

/**
 * Turns every {{variable}} in `sql` into a bind parameter.
 * Returns { text, values, warnings }; an unresolved variable is an error in
 * `warnings` and leaves `text` undefined, because running the statement with
 * a literal '{{name}}' would do something nobody asked for.
 */
export function bindSqlVariables(sql, context) {
  const values = [];
  const warnings = [];
  let unresolved = false;
  const text = sql.replace(VARIABLE_REGEX, (whole) => {
    const { result, warnings: w } = substituteVariables(whole, context);
    if (result === whole) {
      unresolved = true;
      warnings.push(...w);
      return whole;
    }
    values.push(result);
    return `$${values.length}`;
  });
  return { text: unresolved ? undefined : text, values, warnings };
}

/**
 * Runs one statement. Returns the same shape sendRequest does, so chaining,
 * the request cache and summaries treat a SQL block like any request:
 * status 200 with the rows as a JSON array body, or ok: false with the
 * database's error message. The connection string never appears in it.
 */
export async function runSql({ text, values }, { databaseUrl, timeoutMs = 30000 } = {}) {
  const start = Date.now();
  // SQLAlchemy-style "postgresql+psycopg://" URLs name a driver pg does not need.
  const connectionString = databaseUrl.replace(/^postgres(?:ql)?\+\w+:/, 'postgresql:');
  const client = new pg.Client({ connectionString, statement_timeout: timeoutMs, connectionTimeoutMillis: timeoutMs });
  const request = { method: 'SQL', url: 'SQL', headers: [], body: text };
  try {
    await client.connect();
    const result = await client.query({ text, values });
    const rows = result.rows ?? [];
    return {
      ok: true,
      status: 200,
      statusText: `${result.command ?? 'OK'} ${result.rowCount ?? rows.length}`,
      headers: [['content-type', 'application/json']],
      body: JSON.stringify(rows),
      durationMs: Date.now() - start,
      request,
    };
  } catch (err) {
    return { ok: false, error: `SQL error: ${err && err.message ? err.message : String(err)}`, durationMs: Date.now() - start, request };
  } finally {
    await client.end().catch(() => {});
  }
}
