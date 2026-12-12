const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const policy = require('../src/main/ipc-policy');
const formats = require('../src/shared/format-selection');

function windowFor(page) {
  const url = pathToFileURL(path.resolve(__dirname, '../src/renderer', page)).href;
  return { webContents: { mainFrame: { url } } };
}

test('only exact local top frames are authorized, with a four-action float ball', () => {
  const main = windowFor('index.html'), ball = windowFor('floatball.html');
  const invoke = (win, name) => policy.authorize({
    sender: win.webContents, senderFrame: win.webContents.mainFrame,
  }, name, main, ball);
  for (const op of ['download:getActiveCount', 'download:pauseAll', 'floatball:toggle', 'floatball:showMain']) invoke(ball, op);
  for (const op of ['config:get', 'download:start', 'shell:openPath', 'clean:run', 'clipboard:read']) {
    invoke(main, op);
    assert.throws(() => invoke(ball, op));
    assert.throws(() => invoke(windowFor('index.html'), op));
  }
  main.webContents.mainFrame.url += '?guest';
  assert.throws(() => invoke(main, 'config:get'));
  main.webContents.mainFrame.url = 'https://example.org';
  assert.throws(() => invoke(main, 'config:get'));
});

test('downloads accept real selectors and reject unknown flags, credentials and output templates', () => {
  const url = 'https://example.invalid/video';
  for (const format of ['best', 'bestaudio', formats.AUTO_SELECTOR, 'best[height<=720]', formats.selectorForHeight(720)]) {
    policy.validateDownload({ url, format, subtitleLang: 'zh', embedThumbnail: false });
  }
  for (const patch of [
    { outputPath: '../file' }, { downloadDir: '/tmp' }, { format: '--list' }, { format: 'best[height=720]' },
    { thumb: 'file:///private' }, { url: 'https://a:b@example.org' }, { url: 'file:///tmp' },
    { subtitleLang: '--all' }, { audioOnly: 'false' }, { playlistIndex: 1 }, { duration: Infinity },
  ]) assert.throws(() => policy.validateDownload({ url, ...patch }));
});

test('config allowlist hides API keys and never forwards a saved key to a new server', () => {
  const config = {
    licenseServer: { enabled: true, url: 'https://example.invalid', apiKey: 'test-secret' },
    proxy: { enabled: false, type: 'http', port: '', server: 'localhost' },
    theme: 'white', downloadDir: '/original',
  };
  const dirs = new policy.Grants();
  const masked = policy.publicConfig(config);
  assert.ok(!JSON.stringify(masked).includes('test-secret'));
  const save = patch => policy.mergeConfig(config, patch, dirs);
  assert.equal(save({ licenseServer: masked.licenseServer }).licenseServer.apiKey, 'test-secret');
  assert.equal(save({ licenseServer: { ...masked.licenseServer, url: 'https://other.invalid' } }).licenseServer.apiKey, '');
  assert.equal(save({ proxy: { port: '8888' } }).proxy.server, 'localhost');
  for (const patch of [
    { cacheDir: '/' }, { downloadDir: '/new' }, { maxConcurrent: 99 }, { useCookies: 'true' }, { proxy: { port: '99999' } },
    { licenseServer: { url: 'file:///test' } }, { proxy: { server: 'name:password@x' } }, { speedLimit: '-f' },
  ]) assert.throws(() => save(patch));
});

test('native file selection grants stay separate by role and detect replaced directories', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xget-grants-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const input = path.join(root, 'file.mp4'), outputDir = path.join(root, 'out');
  fs.writeFileSync(input, 'x');
  fs.mkdirSync(outputDir);
  const g = { inputs: new policy.Grants(), dirs: new policy.Grants(), subtitles: new policy.Grants() };
  const job = { input, outputDir, jobId: 'job_1', format: 'mp4' };
  assert.throws(() => policy.validateConversion(job, g));
  g.inputs.add(input);
  g.dirs.add(outputDir);
  policy.validateConversion(job, g);
  assert.throws(() => policy.validateConversion({ ...job, subtitle: input }, g));
  assert.throws(() => policy.validateConversion({ ...job, format: 'invalid' }, g));
  fs.rmdirSync(outputDir);
  fs.symlinkSync(root, outputDir, 'junction');
  assert.throws(() => policy.validateConversion(job, g));
});

test('rename requires preview on apply, system cleanup accepts only specific categories', () => {
  const op = { type: 'index_remove', value: '', replace: '', indexWidth: 2 };
  policy.validateRename(op, false);
  assert.throws(() => policy.validateRename(op, true));
  policy.validateRename({ ...op, previewId: 'a'.repeat(64) }, true);
  for (const arg of [['bad'], ['cache', 'cache'], [], 'temp']) assert.throws(() => policy.validateSimple('clean:run', arg));
  policy.validateSimple('clean:run', ['cache', 'recycle', 'temp']);
});

test('unavailable volumes and output under cleanup roots fail closed, even through directory links', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xget-output-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cache = path.join(root, 'cache', 'dir');
  fs.mkdirSync(cache, { recursive: true });
  const link = path.join(root, 'alias');
  fs.symlinkSync(cache, link, 'junction');
  assert.equal(policy.outputAllowed(root, link), false);
  assert.equal(policy.outputAllowed(root, cache), false);
  assert.equal(policy.outputAllowed(root, path.join(root, 'missing')), false);
  assert.equal(policy.outputAllowed(root, root), true);
});
