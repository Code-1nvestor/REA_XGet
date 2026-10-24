// Exercise real main.js IPC wiring without launching Electron, accessing accounts or writing licenses.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { EventEmitter } = require('events');
const ytdlp = require('../src/main/ytdlp');

function harness(packaged = false) {
  const handlers = {}, processes = [], events = [], logs = [];
  let cleaned = 0, captured;
  const context = vm.createContext({
    console, __dirname: path.resolve(__dirname, '..'),
    process: { platform: 'win32', resourcesPath: 'C:\\Installed App\\resources' },
    require(name) {
      if (name === 'electron') return {
        app: { isPackaged: packaged, disableHardwareAcceleration() {}, whenReady: () => ({ then() {} }), on() {} },
        ipcMain: { handle: (name, cb) => { handlers[name] = cb; } },
      };
      if (name === 'fs') return { existsSync: () => true };
      if (name === 'child_process') return { spawn: (exe, args, options) => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
        processes.push({ child, exe, args, options });
        return child;
      } };
      if (name === './src/main/ytdlp') return {
        ...ytdlp,
        validate: (url, cfg, tools) => ytdlp.validate(url, cfg, tools, () => true),
        createContext: () => ({ env: {}, cleanup: () => cleaned++ }),
        parse: async (url, cfg, tools) => { captured = { url, cfg, tools }; return ytdlp.failure('COOKIE_LOCKED'); },
      };
      if (name === './src/main/license') return { canDownload: () => ({ allowed: true }), getLevel: () => 'pro', LEVELS: { FREE: 'free' } };
      if (name === './src/main/tools') return { log: (...args) => logs.push(args) };
      if (name.startsWith('./src/main/')) return {};
      return require(name);
    },
    send: (channel, data) => events.push({ channel, data }),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8'), context);
  vm.runInContext("config.useCookies = true; config.downloadDir = 'C:\\test-downloads'; mainWindow = { webContents: { send } };", context);
  return { handlers, processes, events, logs, get cleaned() { return cleaned; }, get captured() { return captured; } };
}

for (const packaged of [false, true]) {
  test(`parse IPC uses ${packaged ? 'packaged' : 'development'} runtime and returns structured errors`, async () => {
    const h = harness(packaged);
    const result = await h.handlers['ytdlp:parse']({}, 'https://example.com/video');
    assert.equal(result.code, 'COOKIE_LOCKED');
    assert.ok(h.captured.tools.node.endsWith('node.exe'));
    if (packaged) assert.equal(h.captured.tools.node, 'C:\\Installed App\\resources\\resources\\node.exe');
    else assert.equal(h.captured.tools.node, path.resolve(__dirname, '..', 'resources', 'node.exe'));
    assert.equal(h.logs.flat().join(' ').includes('example.com'), false);
  });
}

test('download keeps Cookie failure, uses bundled JS/FFmpeg, and cleans up without retry', async () => {
  const h = harness();
  const pending = h.handlers['download:start']({}, { url: 'https://example.com/video', format: 'best' });
  const { child, args } = h.processes[0];
  child.emit('spawn');
  assert.equal((await pending).success, true);
  assert.ok(args.includes('--cookies-from-browser'));
  assert.ok(args.includes('--js-runtimes'));
  assert.ok(args.includes('--ffmpeg-location'));
  child.stderr.emit('data', Buffer.from('Could not copy Chrome cookie database SECRET'));
  child.emit('close', 1);
  assert.equal(h.processes.length, 1);
  assert.equal(h.cleaned, 1);
  const result = h.events.find(e => e.channel === 'download:status').data;
  assert.equal(result.code, 'COOKIE_LOCKED');
  assert.equal(result.status, 'failed');
  assert.equal(JSON.stringify([h.events, h.logs]).includes('SECRET'), false);
});

test('spawn error returns failure instead of leaving an unhandled error or successful start', async () => {
  const h = harness();
  const pending = h.handlers['download:start']({}, { url: 'https://example.com/video' });
  const child = h.processes[0].child;
  child.emit('error', Object.assign(new Error('missing'), { code: 'ENOENT' }));
  assert.equal((await pending).code, 'START_FAILED');
  child.emit('close', -2);
  assert.equal(h.cleaned, 1);
});
