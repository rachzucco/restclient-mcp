import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildLogLine, logLevel, redactBody, redactHeaders } from './requestLog.js';

const http = {
  tool: 'run_file',
  resolved: {
    method: 'POST', url: 'http://localhost:8016/auth/login',
    headers: [['Content-Type', 'application/json'], ['Authorization', 'Bearer abc']],
    body: '{"email":"a@example.com","password":"hunter2"}',
  },
  sendResult: {
    ok: true, status: 200, statusText: 'OK', durationMs: 12,
    headers: [['content-type', 'application/json'], ['set-cookie', 'refresh=xyz']],
    body: '{"access_token":"tok","user":{"id":7}}',
  },
  summary: { name: 'login', ok: true },
};

const sql = {
  tool: 'run_file',
  resolved: { method: 'SQL', url: 'SQL', headers: [], body: 'SELECT id\nFROM users WHERE email = $1', values: ['a@example.com'] },
  sendResult: { ok: true, status: 200, statusText: 'SELECT 1', durationMs: 3, headers: [], body: '[{"id":7}]' },
  summary: { name: 'find', ok: false, failedExpectations: 1, expectations: [{ expect: '$[0].id == 8', actual: 7, pass: false }] },
};

describe('requestLog', () => {
  test('is off unless REST_CLIENT_MCP_LOG names a level', () => {
    assert.equal(logLevel({}), 'off');
    assert.equal(logLevel({ REST_CLIENT_MCP_LOG: 'VERBOSE' }), 'verbose');
    assert.equal(logLevel({ REST_CLIENT_MCP_LOG: 'loud' }), 'off');
    assert.equal(buildLogLine(http, {}), undefined);
  });

  test('summary has the outcome and no bodies', () => {
    const line = buildLogLine(http, { REST_CLIENT_MCP_LOG: 'summary' });
    assert.equal(line.event, 'http');
    assert.equal(line.name, 'login');
    assert.equal(line.status, 200);
    assert.equal(line.request, undefined);
    assert.equal(line.response, undefined);
  });

  test('verbose logs the exchange with credentials redacted', () => {
    const line = buildLogLine(http, { REST_CLIENT_MCP_LOG: 'verbose' });
    assert.equal(line.request.headers.Authorization, '[redacted]');
    assert.equal(line.request.headers['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(line.request.body), { email: 'a@example.com', password: '[redacted]' });
    assert.equal(line.response.headers['set-cookie'], '[redacted]');
    assert.deepEqual(JSON.parse(line.response.body), { access_token: '[redacted]', user: { id: 7 } });
  });

  test('verbose logs a SQL block: statement, bind values, rows and expectations', () => {
    const line = buildLogLine(sql, { REST_CLIENT_MCP_LOG: 'verbose' });
    assert.equal(line.event, 'sql');
    assert.equal(line.url, 'SELECT id');
    assert.equal(line.statusText, 'SELECT 1');
    assert.deepEqual(line.request.values, ['a@example.com']);
    assert.equal(line.response.rows, '[{"id":7}]');
    assert.equal(line.failedExpectations, 1);
    assert.equal(line.expectations[0].actual, 7);
  });

  test('a failed block logs its error', () => {
    const failed = { ...sql, sendResult: { ok: false, error: 'SQL error: boom', durationMs: 1 } };
    const line = buildLogLine(failed, { REST_CLIENT_MCP_LOG: 'verbose' });
    assert.equal(line.error, 'SQL error: boom');
    assert.equal(line.response, undefined);
  });

  test('bodies are cut to REST_CLIENT_MCP_LOG_MAX_BODY characters', () => {
    assert.equal(redactBody('x'.repeat(30), 10), `${'x'.repeat(10)}… [20 more characters]`);
    const line = buildLogLine(sql, { REST_CLIENT_MCP_LOG: 'verbose', REST_CLIENT_MCP_LOG_MAX_BODY: '4' });
    assert.ok(line.response.rows.startsWith('[{"i…'));
  });

  test('redactHeaders keeps other headers as they are', () => {
    assert.deepEqual(redactHeaders([['Cookie', 'a=b'], ['Accept', '*/*']]), [['Cookie', '[redacted]'], ['Accept', '*/*']]);
  });
});
