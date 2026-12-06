// SQL blocks in the editor: a block whose request line is `SQL` holds one
// PostgreSQL statement. Its rows are shown as a JSON response and cached like
// any named response, so `{{name.response.body.$[0].column}}` chains from it.
// The same rules as the MCP server's mcp-server/src/sqlRunner.js:
// {{variables}} become bind parameters, and only local databases are used
// unless REST_CLIENT_MCP_ALLOW_REMOTE_SQL=1.

import * as fs from 'fs';
import * as path from 'path';
import { Client } from 'pg';

export const SqlRequestLineRegex = /^\s*SQL\s*$/;
const LocalHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export interface SqlResult {
    command: string;
    rowCount: number;
    rows: unknown[];
    durationMs: number;
}

function readDotenvValue(filePath: string, key: string): string | undefined {
    if (!fs.existsSync(filePath)) {
        return undefined;
    }
    for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
        const match = /^\s*(?:export\s+)?([\w.-]+)\s*=\s*(.*)$/.exec(line);
        if (!match || match[1] !== key) {
            continue;
        }
        const value = match[2].trim();
        const quoted = /^(['"])(.*)\1$/.exec(value);
        return quoted ? quoted[2] : value;
    }
    return undefined;
}

/**
 * The database for a SQL block, first found wins: the `databaseUrl` variable,
 * REST_CLIENT_MCP_DATABASE_URL, then DATABASE_URL in the nearest .env that has
 * one, walking up from the .http file's folder.
 */
export function resolveDatabaseUrl(variableValue: string | undefined, httpFileDir: string | undefined): string | undefined {
    if (variableValue && !variableValue.includes('{{')) {
        return variableValue;
    }
    if (process.env.REST_CLIENT_MCP_DATABASE_URL) {
        return process.env.REST_CLIENT_MCP_DATABASE_URL;
    }
    let dir = httpFileDir;
    while (dir) {
        const value = readDotenvValue(path.join(dir, '.env'), 'DATABASE_URL');
        if (value) {
            return value;
        }
        const parent = path.dirname(dir);
        if (parent === dir) {
            break;
        }
        dir = parent;
    }
    return undefined;
}

/** An error message, or undefined when the URL may be used. */
export function checkDatabaseUrl(databaseUrl: string): string | undefined {
    if (process.env.REST_CLIENT_MCP_ALLOW_REMOTE_SQL === '1') {
        return undefined;
    }
    let host: string;
    try {
        host = new URL(databaseUrl).hostname;
    } catch {
        return 'The database URL could not be parsed.';
    }
    if (!LocalHosts.has(host)) {
        return `SQL blocks run against a local database only; this one is on '${host}'. Set REST_CLIENT_MCP_ALLOW_REMOTE_SQL=1 to allow it.`;
    }
    return undefined;
}

export async function runSql(text: string, values: string[], databaseUrl: string, timeoutMs: number): Promise<SqlResult> {
    // SQLAlchemy-style "postgresql+psycopg://" URLs name a driver pg does not need.
    const connectionString = databaseUrl.replace(/^postgres(?:ql)?\+\w+:/, 'postgresql:');
    const client = new Client({ connectionString, statement_timeout: timeoutMs || undefined, connectionTimeoutMillis: timeoutMs || undefined });
    const start = Date.now();
    try {
        await client.connect();
        const result = await client.query({ text, values });
        const rows = result.rows ?? [];
        return { command: result.command ?? 'OK', rowCount: result.rowCount ?? rows.length, rows, durationMs: Date.now() - start };
    } finally {
        await client.end().catch(() => undefined);
    }
}
