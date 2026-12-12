const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xget-tools-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cache = path.join(root, 'cache');
  const temp = path.join(root, 'temp');
  const outside = path.join(root, 'personal');
  for (const dir of [cache, temp, outside]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(outside, 'keep'), 'personal data');

  // No real PID queries, shell commands or access to the shared temporary directory.
  const calls = [];
  const sandbox = {
    module: { exports: {} },
    process: {
      platform: 'win32', env: { SystemRoot: 'C:\\Windows' },
      kill(pid, signal) {
        assert.equal(signal, 0);
        if (pid === 100) throw Object.assign(new Error(), { code: 'ESRCH' });
        if (pid === 200) throw Object.assign(new Error(), { code: 'EPERM' });
        return true;
      },
    },
    require(name) {
      switch (name.replace(/^node:/, '')) {
        case 'child_process':
          return { execFileSync(...args) { calls.push(args); return 'test-version'; } };
        case 'os': return { tmpdir: () => outside };
        case 'fs': case 'path': case 'crypto': return require(name);
        default: throw new Error('unexpected dependency ' + name);
      }
    },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/main/tools'), 'utf8'), sandbox);
  return { root, cache, temp, outside, calls, tools: sandbox.module.exports };
}

function job(temp, name, pid, stale = true) {
  const dir = path.join(temp, name);
  const marker = path.join(dir, '.xget-owner.json');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'data'), '123');
  if (pid) fs.writeFileSync(marker, JSON.stringify({ name, pid }));
  if (stale) {
    const old = new Date(Date.now() - 48 * 3600000);
    if (pid) fs.utimesSync(marker, old, old);
    fs.utimesSync(dir, old, old);
  }
  return dir;
}

test('temp cleanup requires an old marked app job with a verifiably exited owner', t => {
  const { temp, cache, tools, outside } = fixture(t);
  const removed = job(temp, 'xget-ytdlp-ABC123', 100);
  const preserved = [
    job(temp, 'xget-ytdlp-unmark', null),
    job(temp, 'xget-ytdlp-active', 300),
    job(temp, 'xget-ytdlp-noperm', 200),
    job(temp, 'xget-ytdlp-recent', 100, false),
    job(temp, 'unknown', 100),
    job(outside, 'xget-ytdlp-ABC123', 100),
  ];
  const scan = tools.scanClean(cache).categories.find(c => c.id === 'temp');
  assert.equal(scan.path, temp);
  assert.equal(scan.size, 3 + fs.statSync(path.join(removed, '.xget-owner.json')).size);
  const result = tools.runClean(['temp'], cache);
  assert.equal(result.success, true);
  assert.equal(result.freed, scan.size);
  assert.equal(fs.existsSync(removed), false);
  for (const file of preserved) assert.ok(fs.existsSync(path.join(file, 'data')));
  assert.ok(fs.existsSync(path.join(outside, 'keep')));
});

test('cleanup refuses root and nested junctions and excludes task directories', t => {
  const { cache, temp, tools, outside } = fixture(t);
  fs.rmdirSync(temp);
  fs.symlinkSync(outside, temp, 'junction');
  assert.equal(tools.runClean(['temp'], cache).success, false);
  fs.symlinkSync(outside, path.join(cache, 'nested'), 'junction');
  fs.writeFileSync(path.join(cache, 'unused'), '1234');
  const staging = path.join(cache, '.xget-download-job');
  fs.mkdirSync(staging);
  fs.writeFileSync(path.join(staging, 'partial'), '1234');
  assert.equal(tools.scanClean(cache).categories.find(c => c.id === 'cache').size, 4);
  assert.equal(tools.runClean(['cache'], cache).freed, 4);
  assert.ok(fs.existsSync(path.join(staging, 'partial')));
  assert.ok(fs.existsSync(path.join(outside, 'keep')));
  assert.equal(fs.existsSync(path.join(cache, 'unused')), false);
});

test('cache alias and unknown categories are rejected before cleanup', t => {
  const { cache, tools, outside } = fixture(t);
  fs.rmdirSync(cache);
  fs.symlinkSync(outside, cache, 'junction');
  assert.equal(tools.runClean(['cache'], cache).success, false);
  assert.equal(tools.runClean(['cache'], outside).success, false);
  assert.equal(tools.runClean(['cache', 'other'], cache).success, false);
  assert.ok(fs.existsSync(path.join(outside, 'keep')));
});

test('diagnosis ignores booleans and directories, preserves existing .write_test and checks actual tool', t => {
  const { tools, calls, cache, outside } = fixture(t);
  const config = { downloadDir: outside, cacheDir: cache };
  const old = path.join(outside, '.write_test');
  fs.writeFileSync(old, 'untouched');
  const invalid = tools.runDiagnose({ tools: { ytDlp: true, ffmpeg: outside }, config });
  assert.ok(invalid.issueCount >= 4);
  assert.equal(calls.length, 0);
  const file = path.join(outside, 'yt-dlp.exe');
  fs.writeFileSync(file, 'mock only');
  const report = tools.runDiagnose({ tools: { ytDlp: file }, config }).report;
  assert.ok(report.some(r => r.ok && r.detail === 'test-version'));
  assert.equal(calls[0][0], file);
  assert.equal(calls[0][1].includes('--version'), true);
  assert.equal(fs.readFileSync(old, 'utf8'), 'untouched');
  assert.deepEqual(fs.readdirSync(outside).sort(), ['.write_test', 'keep', 'yt-dlp.exe']);
});

test('recycle invocation uses absolute system PowerShell and a fixed command (mock only)', t => {
  const { tools, calls, cache } = fixture(t);
  assert.equal(tools.runClean(['recycle'], cache).success, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.ok(calls[0][1].includes('-NoProfile'));
  assert.ok(calls[0][1].includes('-NonInteractive'));
});
