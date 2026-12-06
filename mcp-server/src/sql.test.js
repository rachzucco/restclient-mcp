import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseHttpFile } from './httpFileParser.js';
import { bindSqlVariables, checkDatabaseUrl } from './sqlRunner.js';
import { evaluateExpectations } from './expectations.js';

test('a SQL block parses to method SQL with its statement as the body, plus its @expect lines', () => {
  const [req] = parseHttpFile('### Count\n# @name count\n# @expect $[0].n == 3\nSQL\nSELECT count(*) AS n\nFROM t\nWHERE id = {{id}}\n');
  assert.equal(req.method, 'SQL');
  assert.equal(req.name, 'count');
  assert.equal(req.body, 'SELECT count(*) AS n\nFROM t\nWHERE id = {{id}}');
  assert.deepEqual(req.expects, ['$[0].n == 3']);
});

test('variables become bind parameters, never SQL text', () => {
  const ctx = { inputVariables: { id: "1; DROP TABLE users", name: 'x' } };
  const { text, values } = bindSqlVariables("SELECT * FROM t WHERE id = {{id}} AND n = {{name}} OR id = {{id}}", ctx);
  assert.equal(text, 'SELECT * FROM t WHERE id = $1 AND n = $2 OR id = $3');
  assert.deepEqual(values, ['1; DROP TABLE users', 'x', '1; DROP TABLE users']);
});

test('an unresolved variable stops the statement', () => {
  const { text, warnings } = bindSqlVariables('SELECT {{missing}}', {});
  assert.equal(text, undefined);
  assert.ok(warnings.length > 0);
});

test('SQL runs against a local database only, unless allowed', () => {
  assert.equal(checkDatabaseUrl('postgresql://u:p@localhost:5432/x', {}), undefined);
  assert.equal(checkDatabaseUrl('postgresql://u:p@127.0.0.1/x', {}), undefined);
  assert.match(checkDatabaseUrl('postgresql://u:p@postgres.xnet.com/x', {}), /local database only/);
  assert.equal(checkDatabaseUrl('postgresql://u:p@postgres.xnet.com/x', { REST_CLIENT_MCP_ALLOW_REMOTE_SQL: '1' }), undefined);
  assert.match(checkDatabaseUrl('not a url', {}), /could not be parsed/);
});

test('@expect compares numbers as numbers, and reports what it found', () => {
  const body = JSON.stringify([{ quantity: '150.00000000', voided: true, email: 'a@example.com', gone: null }]);
  const r = evaluateExpectations([
    '$[0].quantity == 150', '$.length == 1', '$[0].voided == true', '$[0].email == a@example.com',
    '$[0].gone == null', '$[0].quantity > 100', '$[0].quantity == 151', '$[1].quantity == 1',
  ], body);
  assert.deepEqual(r.map(x => x.pass), [true, true, true, true, true, true, false, false]);
  assert.equal(r[6].actual, '150.00000000');
  assert.equal(r[7].actual, '(nothing at that path)');
});
