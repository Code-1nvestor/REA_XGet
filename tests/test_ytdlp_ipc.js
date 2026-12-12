// Exercise real main.js IPC wiring without launching Electron, accessing accounts or writing licenses.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { EventEmitter } = require('events');
const ytdlp = require('../src/main/ytdlp');
const formats = require('../src/shared/format-selection');
const download = require('../src/main/download');
const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'xget-ipc-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function harness(packaged = false, { missingFfmpeg = false } = {}) {
  const handlers = {}, rawHandlers = {}, processes = [], events = [], logs = [];
  const senderFrame = { url: require('node:url').pathToFileURL(path.resolve(__dirname, '../src/renderer/index.html')).href };
  const sender = { mainFrame: senderFrame, send: (channel, data) => events.push({ channel, data }) };
  let cleaned = 0, captured;
  const context = vm.createContext({
    console, AbortController, __dirname: path.resolve(__dirname, '..'),
    process: { platform: 'win32', resourcesPath: 'C:\\Installed App\\resources' },
    require(name) {
      if (name === 'electron') return {
        app: { isPackaged: packaged, enableSandbox() {}, requestSingleInstanceLock: () => true, disableHardwareAcceleration() {}, whenReady: () => ({ then() {} }), on() {} },
        ipcMain: { handle: (name, cb) => { rawHandlers[name] = cb;
          handlers[name] = (_, ...args) => cb({ sender, senderFrame }, ...args); } },
      };
      if (name === 'fs') return { existsSync: file => !(missingFfmpeg && /[\\/]ffmpeg\.exe$/.test(file)) };
      if (name === './src/main/ipc-policy') return require('../src/main/ipc-policy');
      if (name === './src/main/scheduler') return require('../src/main/scheduler');
      if (name === './src/main/download') {
        const exists = context.require('fs').existsSync;
        const deps = {
          exists, spawn: context.require('child_process').spawn,
          createContext: context.require('./src/main/ytdlp').createContext,
          probe: async () => ({ success: true, hasAudio: true, hasVideo: true, width: 3840, height: 2160, duration: 10 }),
        };
        return {
          checkDownload: (...args) => download.checkDownload(...args, exists),
          runDownload: (...args) => download.runDownload(...args, deps),
        };
      }
      if (name === 'child_process') return { spawn: (exe, args, options) => {
        const child = new EventEmitter();
        child.kill = () => { child.killed = true; };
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
    root, sender,
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8'), context);
  vm.runInContext("APP_DATA_DIR = root; config.useCookies = true; config.downloadDir = root; mainWindow = { isDestroyed: () => false, webContents: sender };", context);
  return { handlers, rawHandlers, sender, processes, events, logs, get cleaned() { return cleaned; }, get captured() { return captured; } };
}

for (const packaged of [false, true]) {
  test(`parse IPC uses ${packaged ? 'packaged' : 'development'} runtime and returns structured errors`, async () => {
    const h = harness(packaged);
    const result = await h.handlers['ytdlp:parse']({}, 'https://example.com/video');
    assert.equal(result.code, 'COOKIE_LOCKED');
    assert.ok(h.captured.tools.node.endsWith('node.exe'));
    if (packaged) assert.equal(h.captured.tools.node, path.join('C:\\Installed App\\resources', 'resources', 'node.exe'));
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
  await new Promise(setImmediate);
  assert.equal(h.processes.length, 1);
  assert.equal(h.cleaned, 1);
  const result = h.events.find(e => e.channel === 'download:status' && e.data.status === 'failed').data;
  assert.equal(result.code, 'COOKIE_LOCKED');
  assert.equal(result.status, 'failed');
  assert.equal(JSON.stringify([h.events, h.logs]).includes('SECRET'), false);
});

test('spawn error marks accepted task failed without an unhandled error', async () => {
  const h = harness();
  const pending = h.handlers['download:start']({}, { url: 'https://example.com/video' });
  const child = h.processes[0].child;
  child.emit('error', Object.assign(new Error('missing'), { code: 'ENOENT' }));
  const accepted = await pending;
  child.emit('close', -2);
  await new Promise(setImmediate);
  const [task] = h.handlers['download:list']({});
  assert.equal(task.taskId, accepted.taskId);
  assert.equal(task.status, 'failed');
  assert.equal(task.code, 'START_FAILED');
  assert.equal(h.cleaned, 1);
});

test('legacy 4K preset requests exact-height video plus audio, with compatible merge containers and unique quality filename', async () => {
  const h = harness();
  const pending = h.handlers['download:start']({}, { url: 'https://example.com/video', format: 'best[height<=2160]' });
  const { child, args } = h.processes[0];
  assert.equal(args[args.indexOf('-f') + 1], formats.selectorForHeight(2160));
  assert.equal(args[args.indexOf('--merge-output-format') + 1], 'mp4/mkv');
  assert.match(args[args.indexOf('-o') + 1], /%\(height\)sp/);
  assert.match(args[args.indexOf('-o') + 1], /%\(id\)s/);
  assert.equal(args[args.indexOf('--format-sort') + 1], 'res,ext:mp4:m4a');
  child.emit('spawn');
  assert.equal((await pending).success, true);
  fs.writeFileSync(path.join(h.processes[0].options.cwd, '4K.mp4'), 'fixture');
  child.stdout.emit('data', Buffer.from('[Merger] Merging formats\nXGET_FILE:"4K.mp4"\n'));
  child.emit('close', 0);
  await new Promise(setImmediate);
  assert.equal(h.events.some(e => e.data.status === 'merging'), true);
  assert.equal(h.events.some(e => e.data.status === 'completed'), true);
});

test('automatic, MP3 and only-subtitle requests preserve their own policies', async () => {
  for (const [opts, expected, merger] of [
    [{}, formats.AUTO_SELECTOR, true],
    [{ format: 'best' }, formats.AUTO_SELECTOR, true],
    [{ format: 'best[height<=2160]', audioOnly: true }, 'bestaudio/best', false],
    [{ format: 'best[height<=2160]', subtitleMode: 'only-subtitle' }, 'best', false],
    [{ format: 'bestaudio' }, 'bestaudio', false],
  ]) {
    const h = harness();
    const pending = h.handlers['download:start']({}, { url: 'https://example.com/video', ...opts });
    const { child, args } = h.processes[0];
    assert.equal(args[args.indexOf('-f') + 1], expected);
    assert.equal(args.includes('--merge-output-format'), merger);
    if (opts.audioOnly) assert.equal(args.includes('-x'), true);
    if (opts.subtitleMode) assert.equal(args.includes('--skip-download'), true);
    child.emit('spawn'); await pending; child.emit('close', 0);
  }
});

test('missing FFmpeg rejects merge/MP3 before spawning, but permits original audio and only-subtitle', async () => {
  for (const opts of [{ format: 'best[height<=2160]' }, { audioOnly: true }]) {
    const h = harness(false, { missingFfmpeg: true });
    const result = await h.handlers['download:start']({}, { url: 'https://example.com/video', ...opts });
    assert.equal(result.code, 'FFMPEG_MISSING');
    assert.equal(h.processes.length, 0);
  }
  for (const opts of [{ format: 'bestaudio' }, { subtitleMode: 'only-subtitle', format: 'best[height<=2160]' }]) {
    const h = harness(false, { missingFfmpeg: true });
    const pending = h.handlers['download:start']({}, { url: 'https://example.com/video', ...opts });
    h.processes[0].child.emit('spawn');
    assert.equal((await pending).success, true);
    h.processes[0].child.emit('close', 0);
  }
});

test('unavailable requested quality reports failure once, without lower-quality fallback', async () => {
  const h = harness();
  const pending = h.handlers['download:start']({}, { url: 'https://example.com/video', format: formats.selectorForHeight(2160) });
  const child = h.processes[0].child;
  child.emit('spawn'); await pending;
  child.stderr.emit('data', Buffer.from('Requested format is not available. SECRET'));
  child.emit('close', 1);
  await new Promise(setImmediate);
  assert.equal(h.processes.length, 1);
  const result = h.events.find(e => e.channel === 'download:status' && e.data.status === 'failed').data;
  assert.equal(result.code, 'FORMAT_UNAVAILABLE');
  assert.equal(result.status, 'failed');
  assert.equal(JSON.stringify(h.events).includes('SECRET'), false);
});

test('IPC pause all covers queued jobs and merging workers, retry uses original task', async () => {
  const h = harness();
  const start = () => h.handlers['download:start']({}, { url: 'https://example.com/video' });
  const ids = (await Promise.all([start(), start(), start(), start()])).map(r => r.taskId);
  assert.equal(h.processes.length, 3);
  h.processes[0].child.stdout.emit('data', Buffer.from('[Merger]'));
  assert.equal(h.handlers['download:pauseAll'](), 4);
  assert.ok(h.processes.every(p => p.child.killed));
  assert.equal(h.handlers['download:resume']({}, ids[0]), true);
  assert.equal(h.processes.length, 3);
  h.processes[0].child.emit('close', 1);
  await new Promise(setImmediate);
  assert.equal(h.processes.length, 4);
  h.processes[3].child.emit('close', 1);
  await new Promise(setImmediate);
  assert.equal(h.handlers['download:retry']({}, ids[0]), true);
  assert.equal(h.processes.length, 5);
  assert.equal(h.handlers['download:list']()[0].attempt, 3);
});

test('all privileged handlers reject foreign contents and child frames before action', () => {
  const { rawHandlers, sender, processes } = harness();
  assert.ok(Object.keys(rawHandlers).length >= 40);
  const impostor = { mainFrame: sender.mainFrame };
  for (const [name, handler] of Object.entries(rawHandlers)) {
    assert.throws(() => handler({ sender: impostor, senderFrame: impostor.mainFrame }), /许可/, name);
    assert.throws(() => handler({ sender, senderFrame: { ...sender.mainFrame } }), /许可/, name);
  }
  assert.equal(processes.length, 0);
});

test('trusted UI still cannot submit arbitrary templates, paths or cleanup jobs', async () => {
  const { handlers, processes } = harness();
  const url = 'https://example.com';
  await assert.rejects(handlers['download:start']({}, { url, outputPath: 'any-file' }), /许可/);
  await assert.rejects(handlers['converter:probe']({}, 'unselected'), /许可/);
  assert.throws(() => handlers['rename:preview']({}, 'unselected', {}), /许可/);
  assert.throws(() => handlers['clean:run']({}, ['unknown']), /许可/);
  assert.equal(handlers['shell:openPath']({}, process.execPath), false);
  assert.equal(processes.length, 0);
});
