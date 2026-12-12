const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { stopAll } = require('../src/main/process-control');
const { runDownload } = require('../src/main/download');
const ytdlp = require('../src/main/ytdlp');

function child(pid) {
  const proc = new EventEmitter();
  proc.pid = pid;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = () => {
    proc.killed = true;
    proc.emit('close', null);
  };
  return proc;
}

// Neither taskkill nor a real PID is used by these platform tests.
function harness(platform) {
  const calls = [], module = {};
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/main/process-control'), 'utf8'), {
    module, setTimeout, clearTimeout,
    process: {
      platform, pid: 42, env: { SystemRoot: 'D:\\Windows' },
      kill: (...args) => calls.push(args),
    },
    require(name) {
      if (name === 'node:path') return path;
      assert.equal(name, 'node:child_process');
      return { execFile: (...args) => calls.push(args) };
    },
  });
  function start(pid) {
    return module.exports.launch((file, args, opts) => {
      assert.equal(opts.detached, platform !== 'win32');
      assert.equal(opts.shell, false);
      return child(pid);
    }, 'tool', [], { timeout: 60000 });
  }
  return { start, calls, stop: module.exports.stopAll };
}

test('Windows shutdown targets a live owned PID once, never a closed or reused PID', () => {
  const { start, stop, calls } = harness('win32');
  start(60).proc.emit('exit', 0);
  start(61).proc.emit('close', 0);
  start(62).proc.exitCode = 0;
  start(63).proc.signalCode = 'SIGTERM';
  const live = start(64);
  const unrelated = [start(1), start(42), start(-42)];
  stop();
  stop();
  assert.equal(calls.length, 1);
  assert.ok(unrelated.every(job => !job.proc.killed));
  const [exe, args, opts, callback] = calls[0];
  assert.equal(exe, 'D:\\Windows\\System32\\taskkill.exe');
  assert.deepEqual(Array.from(args), ['/PID', '64', '/T', '/F']);
  assert.equal(opts.shell, false);
  callback(new Error('taskkill failed'));
  assert.equal(live.proc.killed, true);
});

test('POSIX cancellation targets only the new process group', () => {
  const { start, stop, calls } = harness('linux');
  const one = start(101);
  start(102).proc.emit('exit', 0);
  one.stop('CANCELLED');
  stop();
  assert.deepEqual(calls, [[-101, 'SIGKILL']]);
});

const tools = { ytDlp: 'yt-dlp', node: 'node', ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' };
const url = 'https://example.invalid/';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xget-process-'));
  t.after(() => {
    stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const tempRoot = path.join(root, 'temp');
  const proc = child();
  const deps = { spawn: () => proc, exists: () => true };
  return { root, tempRoot, proc, deps };
}

test('isolated tool directories have owner markers, reject links, and exclude secrets', t => {
  const { root, tempRoot } = fixture(t);
  const key = 'XGET_TEST_UNUSED_SECRET';
  const previous = process.env[key];
  process.env[key] = 'hidden';
  try {
    const { env, cleanup } = ytdlp.createContext(tempRoot);
    assert.equal(env[key], undefined);
    assert.equal(env.NODE_OPTIONS, undefined);
    assert.equal(env.PYTHONPATH, undefined);
    assert.equal(env.HTTP_PROXY, process.env.HTTP_PROXY);
    assert.equal(path.dirname(env.TEMP), tempRoot);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(env.TEMP, '.xget-owner.json'))),
      { pid: process.pid, name: path.basename(env.TEMP) });
    cleanup();
    assert.deepEqual(fs.readdirSync(tempRoot), []);
    const link = path.join(root, 'linked');
    fs.symlinkSync(tempRoot, link, 'junction');
    assert.throws(() => ytdlp.createContext(link));
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

test('parse cleanup handles normal close, timeout and application shutdown', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const reason of ['success', 'TIMEOUT', 'CANCELLED']) {
    const { tempRoot, proc, deps } = fixture(t);
    const pending = ytdlp.parse(url, { tempRoot }, tools, deps);
    proc.stdout.emit('data', Buffer.from('{"title":"fixture"}'));
    if (reason === 'success') proc.emit('close', 0);
    if (reason === 'TIMEOUT') t.mock.timers.tick(60000);
    stopAll();
    const result = await pending;
    assert.equal(result.success ? 'success' : result.code, reason);
    assert.equal(Boolean(proc.killed), reason !== 'success');
    assert.deepEqual(fs.readdirSync(tempRoot), []);
  }
});

test('idle download deadline resets on output, extends during merge and expires once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { root, tempRoot, proc, deps } = fixture(t);
  const controls = { signal: new AbortController().signal, report() {}, stage() {} };
  const task = { taskId: randomUUID(), options: { url, downloadDir: root } };
  const pending = runDownload(task, controls, { tempRoot }, tools, deps);
  t.mock.timers.tick(290000);
  proc.stderr.emit('data', 'progress');
  t.mock.timers.tick(290000);
  assert.ok(!proc.killed);
  proc.stdout.emit('data', Buffer.from('[Merger] Merging formats\n'));
  t.mock.timers.tick(3500000);
  assert.ok(!proc.killed);
  t.mock.timers.tick(100000);
  assert.equal((await pending).code, 'DOWNLOAD_TIMEOUT');
  assert.equal(proc.killed, true);
  assert.deepEqual(fs.readdirSync(tempRoot), []);
  assert.ok(ytdlp.commonArgs({}, tools).includes('--no-plugin-dirs'));
});
