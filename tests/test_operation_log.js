'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createOperationLog, diagnosticReason, MAX_LOG_BYTES } = require('../src/main/operation-log');

function fixture(t) {
  // Codex's sandbox Temp can reject rotation; keep these synthetic files in the workspace.
  const base = path.resolve(__dirname, '../.tmp_test');
  fs.mkdirSync(base, { recursive: true });
  const directory = fs.mkdtempSync(path.join(base, 'xget-operation-log-test-'));
  t.after(() => {
    if (fs.realpathSync(directory) !== directory || path.dirname(directory) !== base || !path.basename(directory).startsWith('xget-operation-log-test-')) throw new Error('Unsafe test cleanup path');
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}
const read = directory => fs.readFileSync(path.join(directory, 'operation-events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));

test('engine messages become fixed reasons; explicit expiry takes precedence over later HTTP rejection', () => {
  const inputs = [
    [null, 'The provided YouTube account cookies are no longer valid.\nHTTP Error 403: Forbidden', 'SESSION_EXPIRED'],
    [null, 'HTTP Error 403: Forbidden', 'HTTP_403'],
    [null, 'Sign in to confirm you are not a bot.\nHTTP Error 403: Forbidden', 'LOGIN_REQUIRED'],
    [new Error('Command failed: yt-dlp -- https://example.test/?login_required\nRequested format is not available.'), '', 'FORMAT_UNAVAILABLE'],
    [null, 'Requested format is not available.\nAuthentication is required.', 'LOGIN_REQUIRED'],
    [null, 'ERROR: This playlist does not exist.', 'PLAYLIST_UNAVAILABLE'],
    [null, 'Requested format is not available.', 'FORMAT_UNAVAILABLE'],
    [null, 'HTTP Error 429: Too Many Requests', 'HTTP_429'],
    [null, 'HTTP Error 407: Proxy Authentication Required', 'PROXY_AUTH'],
    [{ code: 'ENOSPC' }, '', 'DISK_FULL'],
    [{ code: 'ENOENT', message: 'spawn C:/a/tool.exe ENOENT' }, '', 'TOOL_START_FAILED'],
    [null, 'Permission denied: C:/private/file', 'FILE_PERMISSION'],
    [null, 'No supported JavaScript runtime could be found', 'RUNTIME_FAILED'],
    [null, 'ERROR: Postprocessing: Error while merging formats', 'MERGE_FAILED'],
    [{ code: 'ETIMEDOUT' }, '', 'TIMEOUT'],
    [null, 'Unable to download webpage: connection reset by peer', 'CONNECTION_FAILED'],
    [null, 'unclassified failure SECRET', 'NONE'],
  ];
  for (const [error, stderr, expected] of inputs) assert.equal(diagnosticReason(error, stderr), expected);
});

test('logs persist across new logger instances without credentials, URLs, metadata or raw errors', t => {
  const directory = fixture(t);
  const secret = 'Cookie: SID=secret-cookie; https://example.test/private?token=secret-token C:/Users/private/name';
  const record = createOperationLog(directory);
  record('download', 'NETWORK', diagnosticReason(new Error(secret), 'HTTP Error 403: Forbidden'), 1);
  createOperationLog(directory)('parse', 'NO_MEDIA_FORMATS', 'FORMAT_UNAVAILABLE');
  // Unknown strings/objects are dropped, and arbitrary exit data is never serialized.
  record('download', secret, 'NONE', 1);
  record(secret, 'NETWORK', 'NONE', 1);
  record('download', 'NETWORK', secret, 1);
  record('download', { code: 'NETWORK', cookie: secret }, 'NONE', 1);
  record('download', 'NETWORK', 'HTTP_403', { secret });
  const rows = read(directory);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].reason, 'HTTP_403'); assert.equal(rows[0].exitCode, 1);
  assert.equal(rows[1].code, 'NO_MEDIA_FORMATS'); assert.equal(rows[1].reason, 'FORMAT_UNAVAILABLE');
  assert.equal(rows[2].exitCode, null);
  for (const row of rows) {
    assert.deepEqual(Object.keys(row), ['at', 'pid', 'phase', 'code', 'reason', 'exitCode']);
    assert.match(row.at, /^\d{4}-\d\d-\d\dT.*Z$/);
    assert.equal(Number.isSafeInteger(row.pid), true);
  }
  const text = fs.readFileSync(path.join(directory, 'operation-events.jsonl'), 'utf8');
  for (const marker of ['secret-cookie', 'secret-token', 'example.test', 'C:/Users', 'Cookie:', 'private']) assert.equal(text.includes(marker), false);
});

test('only the current and previous bounded logs are retained after several rotations', t => {
  const directory = fixture(t), record = createOperationLog(directory);
  for (let i = 0; i < 1800; i++) record('download', 'NETWORK', 'HTTP_403', 1);
  const files = fs.readdirSync(directory).sort();
  assert.deepEqual(files, ['operation-events.jsonl', 'operation-events.previous.jsonl']);
  for (const file of files) {
    assert.ok(fs.statSync(path.join(directory, file)).size <= MAX_LOG_BYTES);
    const rows = fs.readFileSync(path.join(directory, file), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.ok(rows.length > 0); assert.ok(rows.every(row => row.reason === 'HTTP_403'));
  }
});

test('invalid paths and write errors are quiet and cannot interrupt the operation', t => {
  for (const directory of ['', '.', null, {}, 1]) assert.doesNotThrow(() => createOperationLog(directory)('download', 'NETWORK'));
  const directory = fixture(t);
  const notDirectory = path.join(directory, 'a-file'); fs.writeFileSync(notDirectory, 'unchanged');
  assert.doesNotThrow(() => createOperationLog(notDirectory)('download', 'NETWORK'));
  assert.equal(fs.readFileSync(notDirectory, 'utf8'), 'unchanged');
  assert.deepEqual(fs.readdirSync(directory), ['a-file']);
});
