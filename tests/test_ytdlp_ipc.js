// Real main.js IPC with simulated subprocesses, accounts, and licensing.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { EventEmitter } = require('events');
const { pathToFileURL } = require('url');
const ytdlp = require('../src/main/ytdlp');
const formats = require('../src/shared/format-selection');

const flush = () => new Promise(resolve => setImmediate(resolve));

function harness(t, packaged = false, { missingFfmpeg = false, extension = false, authError, waitForCookies, parseStderr = 'Could not copy Chrome cookie database' } = {}) {
  const handlers = {}, processes = [], events = [], logs = [], operationRecords = [], located = [];
  let cleaned = 0, captured;
  const base = fs.realpathSync(os.tmpdir());
  const folder = fs.mkdtempSync(path.join(base, 'xget-ipc-'));
  t.after(() => {
    if (path.dirname(fs.realpathSync(folder)) === base && path.basename(folder).startsWith('xget-ipc-')) {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });
  const frame = { url: pathToFileURL(path.resolve(__dirname, '../src/renderer/index.html')).href };
  const sender = { mainFrame: frame, send: (channel, data) => events.push({ channel, data }) };
  const bridge = {
    authorized: true, calls: 0, invalidations: 0,
    requestCookies: async () => {
      bridge.calls++;
      if (authError) throw Object.assign(new Error(authError), { code: authError });
      return waitForCookies ? waitForCookies() : 'test-only';
    },
    invalidate: () => { bridge.invalidations++; bridge.authorized = false; },
  };
  const context = vm.createContext({
    console, AbortController, __dirname: path.resolve(__dirname, '..'),
    process: { platform: 'win32', resourcesPath: path.win32.join('C:/', 'Installed App', 'resources') },
    require(name) {
      if (name === 'electron') return {
        app: { isPackaged: packaged, disableHardwareAcceleration() {}, whenReady: () => ({ then() {} }), on() {} },
        ipcMain: { handle: (channel, cb) => { handlers[channel] = cb; } },
        shell: { showItemInFolder: file => located.push(file) },
      };
      if (name === 'fs') return { ...fs, existsSync: file => !(missingFfmpeg && path.basename(file) === 'ffmpeg.exe') };
      if (name === 'child_process') return { spawn: (exe, args, options) => {
        const child = new EventEmitter();
        child.kill = () => child.emit('close', -1);
        child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
        child.finish = (name = '样例.mp4') => {
          const output = path.join(options.cwd, name);
          fs.writeFileSync(output, 'isolated stub payload');
          const bytes = Buffer.from('XGET_RESULT ' + JSON.stringify(output) + '\n');
          for (let i = 0; i < bytes.length; i += 3) child.stdout.emit('data', bytes.subarray(i, i + 3));
          child.emit('close', 0);
        };
        processes.push({ child, exe, args, options });
        return child;
      } };
      if (name === './src/main/ytdlp') return {
        ...ytdlp,
        validate: (url, cfg, tools) => ytdlp.validate(url, cfg, tools, () => true),
        createContext: () => ({ env: {}, writeCookies: () => 'C:\isolated\cookies.txt', cleanup: () => cleaned++ }),
        parse: (url, cfg, tools, deps) => {
          captured = { url, cfg, tools };
          return ytdlp.parse(url, cfg, tools, {
            ...deps, exists: () => true,
            createContext: () => ({ env: {}, writeCookies: () => 'synthetic-cookie-file', cleanup() {} }),
            execFile: (exe, args, options, done) => done(new Error('exit 1'), '', parseStderr),
          });
        },
      };
      if (name === './src/main/license') return { canDownload: () => ({ allowed: true }), getLevel: () => 'pro', LEVELS: { FREE: 'free' } };
      if (name === './src/main/tools') return { log: (...args) => logs.push(args) };
      if (name === './src/main/converter') return { probeFile: async () => ({ success: true, hasVideo: true, hasAudio: true, height: 2160 }) };
      return name.startsWith('./src/') ? require('.' + name) : require(name);
    },
    testSender: sender, testBridge: bridge, testFolder: folder,
    browserSource: extension ? 'extension' : 'browser',
    recordOperation: (...args) => operationRecords.push(args),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8'), context);
  vm.runInContext("operationLog = recordOperation; config.useCookies = true; config.cookieSource = browserSource; config.downloadDir = testFolder; mainWindow = { webContents: testSender, isDestroyed: () => false }; browserBridge = testBridge;", context);
  const event = { sender, senderFrame: frame };
  const start = async opts => {
    const result = await handlers['download:start'](event, opts);
    await flush();
    return result;
  };
  const last = () => events.filter(e => e.channel === 'download:status').at(-1)?.data;
  return { handlers, processes, events, logs, operationRecords, located, folder, bridge, start, last, event, context, get cleaned() { return cleaned; }, get captured() { return captured; } };
}

test('Chrome extension download obtains fresh state and reports website rejection as reauthorization', async t => {
  const h = harness(t, true, { extension: true });
  for (let i = 0; i < 2; i++) {
    assert.equal((await h.start({ url: 'https://youtube.com/watch?v=test', format: 'best' })).success, true);
    const { child, args } = h.processes[i];
    assert.equal(args.includes('--cookies-from-browser'), false);
    assert.equal(args[args.indexOf('--cookies') + 1], 'C:\isolated\cookies.txt');
    child.emit('spawn');
    if (i === 1) {
      child.stderr.emit('data', Buffer.from('Sign in to confirm you are not a bot SECRET'));
      child.stderr.emit('data', Buffer.from('\n' + 'x'.repeat(5000)));
      child.stderr.emit('data', Buffer.from('\nRequested format is not available.'));
      child.emit('close', 1);
    } else child.finish();
    await flush();
  }
  assert.equal(h.bridge.calls, 2);
  assert.equal(h.cleaned, 2);
  assert.equal(h.bridge.invalidations, 1);
  assert.equal(h.last().code, 'SESSION_REAUTH_REQUIRED');
  assert.deepEqual(h.operationRecords.at(-1), ['download', 'SESSION_REAUTH_REQUIRED', 'LOGIN_REQUIRED', 1]);
  assert.match(h.last().action, /保持 Chrome 打开/);
  assert.equal(JSON.stringify([h.events, h.logs]).includes('SECRET'), false);
});

test('extension authorization failure or untrusted window cannot start downloader', async t => {
  const h = harness(t, false, { extension: true, authError: 'BROWSER_EXTENSION_REQUIRED' });
  assert.equal((await h.handlers['download:start']({}, { url: 'https://youtube.com/watch?v=test' })).code, 'BROWSER_AUTH_INVALID');
  assert.equal(h.bridge.calls, 0);
  assert.equal((await h.start({ url: 'https://youtube.com/watch?v=test' })).success, true);
  assert.equal(h.last().code, 'BROWSER_EXTENSION_REQUIRED');
  assert.equal(h.processes.length, 0);
  assert.equal(h.cleaned, 1);
  assert.equal((await h.handlers['browserAuth:install']({})).success, false);
});

test('revocation stops active extension download and reports cancellation clearly', async t => {
  const h = harness(t, false, { extension: true });
  await h.start({ url: 'https://youtube.com/watch?v=test' });
  h.processes[0].child.emit('spawn');
  vm.runInContext('revokeBrowserJobs()', h.context);
  await flush();
  assert.equal(h.cleaned, 1);
  assert.equal(h.last().code, 'BROWSER_AUTH_REVOKED');
});

test('download remembers expired session even when later stderr exceeds the diagnostic buffer', async t => {
  const h = harness(t, false, { extension: true });
  await h.start({ url: 'https://youtube.com/watch?v=test' });
  const child = h.processes[0].child;
  child.emit('spawn');
  child.stderr.emit('data', Buffer.from('The provided YouTube account cookies are no longer valid. SECRET'));
  child.stderr.emit('data', Buffer.from('x'.repeat(5000) + '\nHTTP Error 403'));
  child.emit('close', 1);
  await flush();
  assert.equal(h.last().code, 'SESSION_REAUTH_REQUIRED');
  assert.equal(h.bridge.invalidations, 1);
  assert.equal(h.cleaned, 1);
  assert.equal(JSON.stringify(h.events).includes('SECRET'), false);
});

test('cancel during Chrome authorization prevents the pending job from launching', async t => {
  let authorize;
  const auth = new Promise(resolve => { authorize = resolve; });
  const h = harness(t, false, { extension: true, waitForCookies: () => auth });
  const result = await h.start({ url: 'https://youtube.com/watch?v=test' });
  assert.equal(h.last().status, 'preparing');
  assert.equal(h.bridge.calls, 1);
  assert.equal(h.handlers['download:remove'](h.event, result.taskId), true);
  authorize('test-only');
  await flush();
  assert.equal(h.processes.length, 0);
  assert.equal(h.cleaned, 1);
  assert.equal(h.handlers['download:list'](h.event).length, 0);
});

test('reports missing subtitles separately and locates the saved file after the directory setting changes', async t => {
  const h = harness(t);
  const video = await h.start({ url: 'https://example.com/video', subtitleMode: 'subtitle', subtitleLang: 'en' });
  const { child, args } = h.processes[0];
  assert.equal(args[args.indexOf('--sub-langs') + 1], 'en.*');
  child.finish();
  await flush();
  const [record] = h.handlers['download:list'](h.event);
  assert.equal(record.status, 'completed');
  assert.match(record.notice, /未提供所选字幕/);
  assert.equal(record.artifacts[0].height, 2160);
  vm.runInContext("config.downloadDir = 'C:/new-output';", h.context);
  assert.equal(h.handlers['download:locate'](h.event, video.taskId, 0).success, true);
  assert.equal(h.located[0], record.artifacts[0].path);
  vm.runInContext('config.downloadDir = testFolder;', h.context);
  await h.start({ url: 'https://example.com/video', subtitleMode: 'only-subtitle', subtitleLang: 'en' });
  h.processes[1].child.emit('close', 0);
  await flush();
  assert.equal(h.last().code, 'SUBTITLE_UNAVAILABLE');
});

test('saving an ordinary setting preserves authorization; disabling browser cookies revokes it', t => {
  const h = harness(t, false, { extension: true });
  let revocations = 0;
  h.bridge.revoke = () => { revocations++; h.bridge.authorized = false; };
  // Exercise the actual config handler while keeping filesystem writes out of this IPC test.
  vm.runInContext('saveConfig = () => {}; ensureDataDir = () => {};', h.context);
  h.handlers['config:set'](h.event, { downloadDir: 'C:\\isolated-test-output' });
  assert.equal(revocations, 0); assert.equal(h.bridge.authorized, true);
  h.handlers['config:set'](h.event, { useCookies: false });
  assert.equal(revocations, 1); assert.equal(h.bridge.authorized, false);
});

for (const packaged of [false, true]) {
  test(`parse IPC uses ${packaged ? 'packaged' : 'development'} runtime and returns structured errors`, async t => {
    const h = harness(t, packaged);
    const result = await h.handlers['ytdlp:parse']({}, 'https://example.com/video');
    assert.equal(result.code, 'COOKIE_LOCKED');
    assert.ok(h.captured.tools.node.endsWith('node.exe'));
    if (packaged) assert.equal(h.captured.tools.node, 'C:\\Installed App\\resources\\resources\\node.exe');
    else assert.equal(h.captured.tools.node, path.resolve(__dirname, '..', 'resources', 'node.exe'));
    assert.equal(h.logs.flat().join(' ').includes('example.com'), false);
  });
}

test('parse IPC logs the fixed cause and only invalidates authorization on explicit verification', async t => {
  const format = 'Requested format is not available.';
  for (const [stderr, code, reason, invalidations] of [
    ['Sign in to confirm you are not a bot.\n' + format, 'SESSION_REAUTH_REQUIRED', 'LOGIN_REQUIRED', 1],
    [format, 'NO_MEDIA_FORMATS', 'FORMAT_UNAVAILABLE', 0],
  ]) {
    const h = harness(t, false, { extension: true, parseStderr: stderr + ' SECRET' });
    const result = await h.handlers['ytdlp:parse'](h.event, 'https://youtube.com/watch?v=synthetic');
    assert.equal(result.code, code);
    assert.deepEqual(h.operationRecords, [['parse', code, reason]]);
    assert.doesNotMatch(JSON.stringify([result, h.logs, h.operationRecords]), /SECRET|youtube\.com\/watch/i);
    assert.equal(h.bridge.calls, 1);
    assert.equal(h.bridge.invalidations, invalidations);
    assert.equal(h.handlers['download:list'](h.event).length, 0);
  }
});

test('download keeps Cookie failure, uses bundled JS/FFmpeg, and cleans up without retry', async t => {
  const h = harness(t);
  const pending = await h.start({ url: 'https://example.com/video', format: 'best' });
  const { child, args } = h.processes[0];
  child.emit('spawn');
  assert.equal((pending).success, true);
  assert.ok(args.includes('--cookies-from-browser'));
  assert.ok(args.includes('--js-runtimes'));
  assert.ok(args.includes('--ffmpeg-location'));
  child.stderr.emit('data', Buffer.from('Could not copy Chrome cookie database SECRET'));
  child.emit('close', 1); await flush();
  assert.equal(h.processes.length, 1);
  assert.equal(h.cleaned, 1);
  const result = h.last();
  assert.equal(result.code, 'COOKIE_LOCKED');
  assert.equal(result.status, 'failed');
  assert.equal(JSON.stringify([h.events, h.logs]).includes('SECRET'), false);
});

test('download records a fixed HTTP cause without keeping raw stderr in diagnostic records', async t => {
  const h = harness(t);
  const pending = await h.start({ url: 'https://example.com/video', format: 'best' });
  const child = h.processes[0].child;
  child.emit('spawn'); pending;
  child.stderr.emit('data', Buffer.from('HTTP Error 403: Forbidden https://example.com/?token=SECRET'));
  child.emit('close', 1); await flush();
  assert.deepEqual(h.operationRecords.at(-1), ['download', 'NETWORK', 'HTTP_403', 1]);
  assert.equal(JSON.stringify(h.operationRecords).includes('SECRET'), false);
});

test('spawn error returns failure instead of leaving an unhandled error or successful start', async t => {
  const h = harness(t);
  const pending = await h.start({ url: 'https://example.com/video' });
  const child = h.processes[0].child;
  child.emit('error', Object.assign(new Error('missing'), { code: 'ENOENT' }));
  assert.equal(pending.success, true);
  child.emit('close', -2); await flush();
  assert.equal(h.last().code, 'START_FAILED');
  assert.equal(h.cleaned, 1);
});

test('split progress records deliver the speed for each task even when the total size is unknown', async t => {
  const h = harness(t);
  const { taskId } = await h.start({ url: 'https://example.com/video' });
  const { child } = h.processes[0];
  child.emit('spawn');
  child.stdout.emit('data', Buffer.from('XGET_PROGRESS downloading\tNA\t65'));
  child.stdout.emit('data', Buffer.from('536\r\n'));
  const snapshot = () => h.events.filter(e => e.channel === 'download:change' && e.data.task.taskId === taskId).at(-1).data.task;
  assert.equal(snapshot().speedBytesPerSecond, 65536);
  assert.equal(snapshot().progress, 0);
  child.stdout.emit('data', Buffer.from('XGET_PROGRESS downloading\t51.5\tNA\n'));
  assert.equal(snapshot().speedBytesPerSecond, null);
  assert.equal(snapshot().progress, 51.5);
  child.stdout.emit('data', Buffer.from('XGET_PROGRESS finished\t100\t65536\n'));
  assert.equal(snapshot().speedBytesPerSecond, null);
  assert.equal(snapshot().progress, 100);
  child.finish();
  await flush();
});

test('legacy 4K preset requests exact-height video plus audio, with compatible merge containers and unique quality filename', async t => {
  const h = harness(t);
  const pending = await h.start({ url: 'https://example.com/video', format: 'best[height<=2160]' });
  const { child, args } = h.processes[0];
  assert.equal(args[args.indexOf('-f') + 1], formats.selectorForHeight(2160));
  assert.equal(args[args.indexOf('--merge-output-format') + 1], 'mp4/mkv');
  assert.match(args[args.indexOf('-o') + 1], /height/);
  assert.match(args[args.indexOf('-o') + 1], /id/);
  assert.equal(args[args.indexOf('--format-sort') + 1], 'res,ext:mp4:m4a');
  child.emit('spawn');
  assert.equal((pending).success, true);
  child.stdout.emit('data', Buffer.from('[Merger] Merging formats\n'));
  child.finish(); await flush();
  assert.equal(h.events.some(e => e.data.status === 'merging'), true);
  assert.equal(h.events.some(e => e.data.status === 'completed'), true);
});

test('ordinary downloads keep the single-video policy used by parsing links with a playlist parameter', async t => {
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

  const h = harness(t);
  const pending = await h.start({ url, format: formats.selectorForHeight(2160) });
  const { child, args } = h.processes[0];
  child.emit('spawn'); assert.equal((pending).success, true); child.emit('close', 0); await flush();
  assert.equal(args.includes('--no-playlist'), true);
  assert.equal(args.includes('--yes-playlist'), false);
  assert.deepEqual(Array.from(args.slice(-2)), ['--', url]);
  assert.equal(args[args.indexOf('-o') + 1].includes('%(playlist_index)s'), false);
});

test('numbering a selected item keeps single video scope and uses its preview position', async t => {
  const url = 'https://www.youtube.com/watch?v=test-video&list=test-playlist';
  const h = harness(t);
  const pending = await h.start({ url, playlistPosition: 5 });
  const { child, args } = h.processes[0];
  child.emit('spawn'); assert.equal((pending).success, true); child.emit('close', 0); await flush();
  assert.equal(args.includes('--yes-playlist'), false);
  assert.equal(args.includes('--no-playlist'), true);
  assert.deepEqual(Array.from(args.slice(-2)), ['--', url]);
  assert.match(path.basename(args[args.indexOf('-o') + 1]), /^005\./);
});

test('open a pure YouTube playlist via preview before scheduling downloads', async t => {
  const h = harness(t);
  const result = await h.start({ url: 'https://www.youtube.com/playlist?list=fixture' });
  assert.equal(result.code, 'PLAYLIST_PREVIEW_REQUIRED');
  assert.equal(h.processes.length, 0);
});

test('collision preserves old media and gives the new media and subtitle the same stem', async t => {
  const h = harness(t);
  fs.writeFileSync(path.join(h.folder, 'fixture.mp4'), 'old video');
  const result = await h.start({ url: 'https://example.com/video', subtitleMode: 'subtitle', subtitleLang: 'en' });
  const { child, options } = h.processes[0];
  fs.writeFileSync(path.join(options.cwd, 'fixture.en.vtt'), 'WEBVTT');
  child.finish('fixture.mp4');
  await flush();
  const record = h.handlers['download:list'](h.event).find(task => task.taskId === result.taskId);
  assert.equal(record.status, 'completed');
  assert.deepEqual(Array.from(record.artifacts, item => path.basename(item.path)), ['fixture (1).mp4', 'fixture (1).en.vtt']);
  assert.equal(fs.readFileSync(path.join(h.folder, 'fixture.mp4'), 'utf8'), 'old video');
});

test('changed download output during probing is never marked complete or published', async t => {
  const h = harness(t);
  const old = path.join(h.folder, 'fixture.mp4');
  fs.writeFileSync(old, 'existing', { flag: 'wx' });
  vm.runInContext("converterModule.probeFile = async (_, file) => { fs.appendFileSync(file, 'changed'); return { success:true, hasVideo:true, hasAudio:true, height:2160 }; };", h.context);
  await h.start({ url: 'https://example.com/video' });
  h.processes[0].child.finish('fixture.mp4');
  await flush();
  assert.equal(h.last().code, 'OUTPUT_WRITE_FAILED');
  assert.deepEqual(fs.readdirSync(h.folder), ['fixture.mp4']);
  assert.equal(fs.readFileSync(old, 'utf8'), 'existing');
});

test('automatic, MP3 and only-subtitle requests preserve their own policies', async t => {
  for (const [opts, expected, merger] of [
    [{}, formats.AUTO_SELECTOR, true],
    [{ format: 'best' }, formats.AUTO_SELECTOR, true],
    [{ format: 'best[height<=2160]', audioOnly: true }, 'bestaudio/best', false],
    [{ format: 'best[height<=2160]', subtitleMode: 'only-subtitle' }, 'best', false],
    [{ format: 'bestaudio' }, 'bestaudio', false],
  ]) {
    const h = harness(t);
    const pending = await h.start({ url: 'https://example.com/video', ...opts });
    const { child, args } = h.processes[0];
    assert.equal(args[args.indexOf('-f') + 1], expected);
    assert.equal(args.includes('--merge-output-format'), merger);
    if (opts.audioOnly) assert.equal(args.includes('-x'), true);
    if (opts.subtitleMode) assert.equal(args.includes('--skip-download'), true);
    assert.equal(pending.success, true);
    child.emit('spawn'); child.emit('close', 0); await flush();
  }
});

test('missing FFmpeg rejects merge/MP3 before spawning, but permits original audio and only-subtitle', async t => {
  for (const opts of [{ format: 'best[height<=2160]' }, { audioOnly: true }]) {
    const h = harness(t, false, { missingFfmpeg: true });
    const result = await h.start({ url: 'https://example.com/video', ...opts });
    assert.equal(result.code, 'FFMPEG_MISSING');
    assert.equal(h.processes.length, 0);
  }
  for (const opts of [{ format: 'bestaudio' }, { subtitleMode: 'only-subtitle', format: 'best[height<=2160]' }]) {
    const h = harness(t, false, { missingFfmpeg: true });
    const pending = await h.start({ url: 'https://example.com/video', ...opts });
    h.processes[0].child.emit('spawn');
    assert.equal((pending).success, true);
    h.processes[0].child.emit('close', 0); await flush();
  }
});

for (const [format, code] of [[formats.selectorForHeight(2160), 'FORMAT_UNAVAILABLE'], ['best', 'NO_MEDIA_FORMATS']]) {
  test('unavailable download format reports ' + code + ' without retrying', async t => {
    const h = harness(t);
    await h.start({ url: 'https://example.com/video', format });
    const child = h.processes[0].child;
    child.emit('spawn');
    child.stderr.emit('data', Buffer.from('Requested format is not available. SECRET'));
    child.emit('close', 1); await flush();
    assert.equal(h.processes.length, 1);
    const result = h.last();
    assert.equal(result.code, code);
    if (code === 'FORMAT_UNAVAILABLE') assert.match(result.action, /其他画质/);
    else assert.doesNotMatch(result.action, /其他画质/);
    assert.equal(result.status, 'failed');
    assert.equal(JSON.stringify(h.events).includes('SECRET'), false);
  });
}
