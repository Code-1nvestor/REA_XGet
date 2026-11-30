// Launch real Electron with temporary settings and a downloader that never uses the network.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const PREFIX = 'xget-download-lifecycle-';

if (!process.versions.electron) {
  const base = fs.realpathSync(os.tmpdir());
  const profile = fs.mkdtempSync(path.join(base, PREFIX));
  try {
    for (const round of ['start', 'restart']) {
      const env = { ...process.env, XGET_TEST_LIFECYCLE: profile, XGET_TEST_ROUND: round };
      delete env.ELECTRON_RUN_AS_NODE;
      const result = spawnSync(require('electron'), [__filename, '--disable-gpu', '--no-sandbox'], {
        timeout: 20000, env, windowsHide: true, encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr || result.error?.message || result.stdout);
      assert.match(result.stdout, new RegExp('LIFECYCLE_OK ' + round));
    }
    console.log('PASS Electron lifecycle: queue limit, safe exit, restart, retry and cancel');
  } finally {
    const resolved = fs.realpathSync(profile);
    if (resolved === profile && path.dirname(resolved) === base && path.basename(resolved).startsWith(PREFIX)) {
      fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
    }
  }
} else {
  const profile = process.env.XGET_TEST_LIFECYCLE;
  const base = fs.realpathSync(os.tmpdir());
  assert.ok(profile && path.dirname(profile) === base && path.basename(profile).startsWith(PREFIX));
  const electron = require('electron');
  const { app, BrowserWindow } = electron;
  const downloads = path.join(profile, 'media', 'XGetClone');
  const appData = path.join(profile, 'XGetClone');
  fs.mkdirSync(downloads, { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  app.setPath('userData', profile);
  app.setPath('downloads', path.dirname(downloads));
  fs.writeFileSync(path.join(appData, 'config.json'), JSON.stringify({ downloadDir: downloads, maxConcurrent: 1, useCookies: false }));

  const Module = require('node:module');
  const { EventEmitter } = require('node:events');
  const cp = require('node:child_process');
  const entry = path.resolve(__dirname, '../main.js');
  const load = Module._load;
  let win;
  let spawned = 0;
  class TestWindow extends BrowserWindow {
    constructor(options) {
      super({ ...options, show: false });
      this.webContents.openDevTools = () => {};
      win = this;
    }
  }
  app.whenReady().then(() => {
    for (const session of [electron.session.defaultSession, electron.session.fromPartition('persist:xget-browser')]) {
      session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, done) => done({ cancel: true }));
    }
  });
  Module._load = function (name, parent, ...rest) {
    if (parent?.filename === entry && name === 'electron') return { ...electron, BrowserWindow: TestWindow };
    if (parent?.filename === entry && name === 'child_process') {
      return { ...cp, spawn(exe, args, options) {
        assert.match(path.basename(exe), /^yt-dlp/);
        assert.equal(path.dirname(options.cwd), fs.realpathSync.native(downloads));
        fs.writeFileSync(path.join(options.cwd, 'synthetic.part'), 'unfinished');
        spawned++;
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => queueMicrotask(() => child.emit('close', null));
        queueMicrotask(() => child.emit('spawn'));
        return child;
      } };
    }
    return load.call(this, name, parent, ...rest);
  };
  require(entry);
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function eventually(predicate) {
    for (let i = 0; i < 100; i++) {
      const value = await predicate();
      if (value) return value;
      await wait(40);
    }
    throw new Error('Isolated main process did not reach the expected state');
  }

  app.whenReady().then(async () => {
    await eventually(() => win && win.webContents.getURL().endsWith('index.html') && !win.webContents.isLoading());
    const evaluate = expression => win.webContents.executeJavaScript(expression);
    const list = () => evaluate('window.api.download.list()');
    const round = process.env.XGET_TEST_ROUND;
    if (round === 'start') {
      for (let i = 0; i < 3; i++) {
        const result = await evaluate(`window.api.download.start({ url: 'https://example.invalid/video-${i}' })`);
        assert.equal(result.success, true);
      }
      await eventually(async () => (await list()).some(task => task.status === 'downloading'));
      assert.deepEqual((await list()).map(task => task.status).sort(), ['downloading', 'waiting', 'waiting']);
      assert.equal(spawned, 1);
    } else {
      const original = await list();
      assert.equal(original.length, 3);
      assert.ok(original.every(task => task.status === 'interrupted'));
      assert.deepEqual(fs.readdirSync(downloads), []);
      assert.equal(spawned, 0);
      const id = JSON.stringify(original[0].taskId);
      assert.equal(await evaluate(`window.api.download.retry(${id})`), true);
      await eventually(() => spawned === 1);
      assert.equal(await evaluate(`window.api.download.remove(${id})`), true);
      await eventually(() => fs.readdirSync(downloads).length === 0);
      assert.equal((await list()).length, 2);
    }
    console.log('LIFECYCLE_OK ' + round);
    app.quit();
  }).catch(error => { console.error(error); app.exit(1); });
}
