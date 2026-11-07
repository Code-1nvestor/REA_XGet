// Exercise real main.js IPC wiring without launching Electron, accessing accounts or writing licenses.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { EventEmitter } = require('events');
const ytdlp = require('../src/main/ytdlp');
const formats = require('../src/shared/format-selection');

function harness(packaged = false, { missingFfmpeg = false, extension = false, authError = null } = {}) {
  const handlers = {}, processes = [], events = [], logs = [], operationRecords = [];
  let cleaned = 0, captured;
  const context = vm.createContext({
    console, AbortController, __dirname: path.resolve(__dirname, '..'),
    process: { platform: 'win32', resourcesPath: 'C:\\Installed App\\resources' },
    require(name) {
      if (name === 'electron') return {
        app: { isPackaged: packaged, disableHardwareAcceleration() {}, whenReady: () => ({ then() {} }), on() {} },
        ipcMain: { handle: (name, cb) => { handlers[name] = cb; } },
      };
      if (name === 'fs') return { existsSync: file => !(missingFfmpeg && /[\\/]ffmpeg\.exe$/.test(file)) };
      if (name === './src/shared/format-selection') return formats;
      if (name === 'child_process') return { spawn: (exe, args, options) => {
        const child = new EventEmitter();
        child.kill = () => child.emit('close', -1);
        child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
        processes.push({ child, exe, args, options });
        return child;
      } };
      if (name === './src/main/ytdlp') return {
        ...ytdlp,
        validate: (url, cfg, tools) => ytdlp.validate(url, cfg, tools, () => true),
        createContext: () => ({ env: {}, writeCookies: () => 'C:\\isolated\\cookies.txt', cleanup: () => cleaned++ }),
        parse: async (url, cfg, tools) => { captured = { url, cfg, tools }; return ytdlp.failure('COOKIE_LOCKED'); },
      };
      if (name === './src/main/license') return { canDownload: () => ({ allowed: true }), getLevel: () => 'pro', LEVELS: { FREE: 'free' } };
      if (name === './src/main/tools') return { log: (...args) => logs.push(args) };
      if (name === './src/main/operation-log') return require('../src/main/operation-log');
      if (name.startsWith('./src/main/')) return {};
      return require(name);
    },
    send: (channel, data) => events.push({ channel, data }),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8'), context);
  context.recordOperation = (...args) => operationRecords.push(args);
  vm.runInContext('operationLog = recordOperation;', context);
  vm.runInContext("config.useCookies = true; config.cookieSource = 'browser'; config.downloadDir = 'C:\\test-downloads'; mainWindow = { webContents: { send } };", context);
  const frame = { url: require('url').pathToFileURL(path.resolve(__dirname, '../src/renderer/index.html')).href };
  const sender = { mainFrame: frame, send: context.send };
  context.testSender = sender;
  const bridge = { authorized: true, calls: 0, invalidations: 0, requestCookies: async () => { bridge.calls++; if (authError) throw Object.assign(new Error(authError), { code: authError }); return 'test-only'; }, invalidate: () => { bridge.invalidations++; bridge.authorized = false; } };
  context.testBridge = bridge;
  if (extension) vm.runInContext("config.cookieSource = 'extension'; mainWindow = { webContents: testSender }; browserBridge = testBridge;", context);
  return { handlers, processes, events, logs, operationRecords, bridge, event: { sender, senderFrame: frame }, context, get cleaned() { return cleaned; }, get captured() { return captured; } };
}

test('Chrome extension download obtains fresh state and reports website rejection as reauthorization', async () => {
  const h = harness(true, { extension: true });
  for (let i = 0; i < 2; i++) {
    const pending = h.handlers['download:start'](h.event, { url: 'https://youtube.com/watch?v=test', format: 'best' });
    await new Promise(resolve => setImmediate(resolve));
    const { child, args } = h.processes[i];
    assert.equal(args.includes('--cookies-from-browser'), false);
    assert.equal(args[args.indexOf('--cookies') + 1], 'C:\\isolated\\cookies.txt');
    child.emit('spawn'); assert.equal((await pending).success, true);
    if (i === 1) child.stderr.emit('data', Buffer.from('Sign in to confirm you are not a bot SECRET'));
    child.emit('close', i === 1 ? 1 : 0);
  }
  assert.equal(h.bridge.calls, 2); assert.equal(h.cleaned, 2); assert.equal(h.bridge.invalidations, 1);
  const result = h.events.filter(e => e.channel === 'download:status').at(-1).data;
  assert.equal(result.code, 'SESSION_REAUTH_REQUIRED'); assert.match(result.action, /保持 Chrome 打开/);
  assert.equal(JSON.stringify([h.events, h.logs]).includes('SECRET'), false);
});

test('extension authorization failure or untrusted window cannot start downloader', async () => {
  const h = harness(false, { extension: true, authError: 'BROWSER_EXTENSION_REQUIRED' });
  assert.equal((await h.handlers['download:start']({}, { url: 'https://youtube.com/watch?v=test' })).code, 'BROWSER_AUTH_INVALID');
  assert.equal(h.bridge.calls, 0);
  assert.equal((await h.handlers['download:start'](h.event, { url: 'https://youtube.com/watch?v=test' })).code, 'BROWSER_EXTENSION_REQUIRED');
  assert.equal(h.processes.length, 0); assert.equal(h.cleaned, 1);
  assert.equal((await h.handlers['browserAuth:install']({})).success, false);
});

test('saving an ordinary setting preserves authorization; disabling browser cookies revokes it', () => {
  const h = harness(false, { extension: true });
  let revocations = 0;
  h.bridge.revoke = () => { revocations++; h.bridge.authorized = false; };
  // Exercise the actual config handler while keeping filesystem writes out of this IPC test.
  vm.runInContext('saveConfig = () => {}; ensureDataDir = () => {};', h.context);
  h.handlers['config:set'](h.event, { downloadDir: 'C:\\isolated-test-output' });
  assert.equal(revocations, 0); assert.equal(h.bridge.authorized, true);
  h.handlers['config:set'](h.event, { useCookies: false });
  assert.equal(revocations, 1); assert.equal(h.bridge.authorized, false);
});

test('revocation stops active extension download and reports cancellation clearly', async () => {
  const h = harness(false, { extension: true });
  const pending = h.handlers['download:start'](h.event, { url: 'https://youtube.com/watch?v=test' });
  await new Promise(resolve => setImmediate(resolve));
  h.processes[0].child.emit('spawn'); await pending;
  vm.runInContext('revokeBrowserJobs()', h.context);
  assert.equal(h.cleaned, 1);
  assert.equal(h.events.find(e => e.channel === 'download:status').data.code, 'BROWSER_AUTH_REVOKED');
});

test('download remembers expired session even when later stderr exceeds the diagnostic buffer', async () => {
  const h = harness(false, { extension: true });
  const pending = h.handlers['download:start'](h.event, { url: 'https://youtube.com/watch?v=test' });
  await new Promise(resolve => setImmediate(resolve));
  const child = h.processes[0].child;
  child.emit('spawn'); await pending;
  child.stderr.emit('data', Buffer.from('The provided YouTube account cookies are no longer valid. SECRET'));
  child.stderr.emit('data', Buffer.from('x'.repeat(5000) + '\nHTTP Error 403'));
  child.emit('close', 1);
  assert.equal(h.events.find(e => e.channel === 'download:status').data.code, 'SESSION_REAUTH_REQUIRED');
  assert.equal(h.bridge.invalidations, 1); assert.equal(h.cleaned, 1);
  assert.equal(JSON.stringify(h.events).includes('SECRET'), false);
});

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

test('download records a fixed HTTP cause without keeping raw stderr in diagnostic records', async () => {
  const h = harness();
  const pending = h.handlers['download:start']({}, { url: 'https://example.com/video', format: 'best' });
  const child = h.processes[0].child;
  child.emit('spawn'); await pending;
  child.stderr.emit('data', Buffer.from('HTTP Error 403: Forbidden https://example.com/?token=SECRET'));
  child.emit('close', 1);
  assert.deepEqual(h.operationRecords.at(-1), ['download', 'NETWORK', 'HTTP_403', 1]);
  assert.equal(JSON.stringify(h.operationRecords).includes('SECRET'), false);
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
  child.stdout.emit('data', Buffer.from('[Merger] Merging formats'));
  child.emit('close', 0);
  assert.equal(h.events.some(e => e.data.status === 'merging'), true);
  assert.equal(h.events.some(e => e.data.status === 'completed'), true);
});

test('ordinary downloads keep the single-video policy used by parsing links with a playlist parameter', async () => {
  const url = 'https://www.youtube.com/watch?v=test-video&list=test-playlist&index=3';
  let parseArgs;
  const parsed = await ytdlp.parse(url, { useCookies: false }, { ytDlp: 'test-engine', node: 'test-node', ffmpeg: 'test-ffmpeg' }, {
    exists: () => true,
    createContext: () => ({ env: {}, cleanup() {} }),
    execFile: (exe, args, options, callback) => { parseArgs = args; callback(null, '{"title":"Test video"}', ''); },
  });
  assert.equal(parsed.success, true);
  assert.equal(parseArgs.includes('--no-playlist'), true);
  assert.deepEqual(parseArgs.slice(-2), ['--', url]);

  const h = harness();
  const pending = h.handlers['download:start']({}, { url, format: formats.selectorForHeight(2160) });
  const { child, args } = h.processes[0];
  child.emit('spawn'); assert.equal((await pending).success, true); child.emit('close', 0);
  assert.equal(args.includes('--no-playlist'), true);
  assert.equal(args.includes('--yes-playlist'), false);
  assert.deepEqual(Array.from(args.slice(-2)), ['--', url]);
  assert.equal(args[args.indexOf('-o') + 1].includes('%(playlist_index)s'), false);
});

test('explicit playlist downloads keep playlist selection and indexed filenames', async () => {
  const url = 'https://www.youtube.com/watch?v=test-video&list=test-playlist';
  const h = harness();
  const pending = h.handlers['download:start']({}, { url, playlistIndex: true });
  const { child, args } = h.processes[0];
  child.emit('spawn'); assert.equal((await pending).success, true); child.emit('close', 0);
  assert.equal(args.includes('--yes-playlist'), true);
  assert.equal(args.includes('--no-playlist'), false);
  assert.deepEqual(Array.from(args.slice(-2)), ['--', url]);
  assert.equal(args[args.indexOf('-o') + 1].includes('%(playlist_index)s.'), true);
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
  assert.equal(h.processes.length, 1);
  const result = h.events.find(e => e.channel === 'download:status').data;
  assert.equal(result.code, 'FORMAT_UNAVAILABLE');
  assert.equal(result.status, 'failed');
  assert.equal(JSON.stringify(h.events).includes('SECRET'), false);
});
