const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { TaskStore } = require('../src/main/task-store');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xget-store-'));
  const file = path.join(dir, 'tasks.sqlite');
  const handles = [];
  function open(codec) {
    const store = new TaskStore(file, codec);
    handles.push(store);
    return store;
  }
  t.after(() => {
    for (const store of handles) store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { open, file };
}

function task(status) {
  const converter = status === 'converting';
  return {
    taskId: randomUUID(), kind: converter ? 'converter' : 'download', status,
    options: converter
      ? { jobId: randomUUID(), input: '/tmp/视频.mp4', format: 'mp3', subtitle: null }
      : { url: 'https://example.invalid/movie?token=test-only', downloadDir: '/tmp', playlistIndex: false },
    attempt: 1, progress: status === 'completed' ? 100 : 0, revision: 2, code: null, action: null,
  };
}

test('committed tasks survive abrupt termination and interrupted tasks pause exactly once', t => {
  const { file, open } = fixture(t);
  const interrupted = ['waiting', 'downloading', 'merging', 'checking', 'converting'].map(task);
  const unchanged = ['completed', 'failed', 'paused'].map(task);
  const child = spawnSync(process.execPath, ['-e', `
    const { TaskStore } = require(process.argv[1]);
    const store = new TaskStore(process.argv[2]);
    for (const task of JSON.parse(process.argv[3])) store.save(task);
    process.kill(process.pid, 'SIGKILL');
  `, require.resolve('../src/main/task-store'), file, JSON.stringify([...interrupted, ...unchanged])],
  { windowsHide: true, timeout: 15000 });
  assert.ifError(child.error);
  assert.notEqual(child.status, 0);
  const expected = [...interrupted.map(t => ({ ...t, status: 'paused', revision: 3 })), ...unchanged];
  const first = open();
  assert.deepEqual(first.load(), expected);
  first.close();
  assert.deepEqual(open().load(), expected);
});

test('upsert keeps order, ignores account fields and removal survives reopening', t => {
  const { open } = fixture(t);
  const store = open();
  const a = task('failed'), b = task('completed');
  store.save(a);
  store.save(b);
  a.revision++;
  a.progress = 12.5;
  store.save({ ...a, proc: {}, options: { ...a.options, proxy: {}, cookies: 'ignored', apiKey: 'ignored' } });
  assert.deepEqual(store.load(), [a, b]);
  store.remove(a.taskId);
  store.close();
  assert.deepEqual(open().load(), [b]);
});

test('codec protects payloads and an incompatible reader cannot overwrite them', t => {
  const { open, file } = fixture(t);
  // Reversible test double for Electron safeStorage. No operating system credentials.
  const codec = {
    encryptString: s => Buffer.from(s).reverse(),
    decryptString: bytes => bytes.reverse().toString(),
  };
  const store = open(codec);
  const a = task('paused');
  store.save(a);
  store.close();
  assert.equal(fs.readFileSync(file).includes('token=test-only'), false);
  assert.throws(() => open(), /加密模式/);
  const reader = open({ ...codec, decryptString() { throw new Error('Wrong profile'); } });
  assert.deepEqual(reader.load(), []);
  assert.equal(reader.skipped, 1);
  reader.close();
  assert.deepEqual(open(codec).load(), [a]);
});

test('bad records are skipped and preserved, traversal IDs and unknown schema versions are rejected', t => {
  const { open, file } = fixture(t);
  const store = open();
  const a = task('failed');
  store.save(a);
  assert.throws(() => store.save({ ...a, taskId: '../other' }), /无效/);
  const db = new DatabaseSync(file);
  try {
    db.prepare('INSERT INTO tasks VALUES (?, ?)').run(randomUUID(), Buffer.from('{'));
    db.prepare('INSERT INTO tasks VALUES (?, ?)').run(randomUUID(), Buffer.from(JSON.stringify(a)));
    assert.deepEqual(store.load(), [a]);
    assert.equal(store.skipped, 2);
    store.close();
    db.exec('PRAGMA user_version = 999');
    assert.throws(() => open(), /版本/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM tasks').get().n, 3);
  } finally { db.close(); }
});

test('a failed recovery write rolls back the entire pause transaction', t => {
  const { open } = fixture(t);
  const codec = { encryptString: s => Buffer.from(s), decryptString: bytes => bytes.toString() };
  const store = open(codec);
  const a = task('waiting'), b = task('converting');
  store.save(a);
  store.save(b);
  let writes = 0;
  const failing = open({ ...codec, encryptString(s) {
    if (++writes === 2) throw new Error('mock write failed');
    return codec.encryptString(s);
  } });
  assert.throws(() => failing.load(), /mock write failed/);
  const first = store.db.prepare('SELECT payload FROM tasks WHERE id = ?').get(a.taskId);
  assert.deepEqual(JSON.parse(Buffer.from(first.payload).toString()), a);
  assert.deepEqual(store.load().map(t => t.status), ['paused', 'paused']);
});
