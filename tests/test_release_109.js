'use strict';

// Opt-in v1.0.9 acceptance with a disposable app profile and retained evidence.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { createHash } = require('node:crypto');
const { pathToFileURL } = require('node:url');

const prefix = 'release-1.0.9-';
const root = path.resolve(__dirname, '..');
const base = path.join(root, '.tmp_test');
const syntheticUrl = 'https://release-fixture.invalid/sample.mp4';
const holdUrl = 'https://release-fixture.invalid/hold-';

function isPublicSample(value) {
  if (!value) return true;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch { return false; }
}

function launcher() {
  const arg = name => process.argv.find(item => item.startsWith(name + '='))?.slice(name.length + 1);
  const bundle = path.resolve(root, arg('--bundle') || 'dist/1.0.9/win-unpacked/resources');
  const url = arg('--url') || '';
  const playlist = arg('--playlist') || '';
  const height = arg('--height') || '';
  const subtitle = arg('--subtitle') || '';
  const once = process.argv.includes('--once');
  assert.ok(isPublicSample(url) && isPublicSample(playlist), 'Use public HTTPS samples without credentials.');
  assert.ok(!height || (url && /^\d{3,4}$/.test(height)), 'An explicit height requires a public media sample.');
  assert.ok(!subtitle || (url && ['all', 'zh', 'en'].includes(subtitle)), 'Use a subtitle choice from the download dialog.');
  assert.ok(!once || url, 'Use --once only with public media.');
  assert.ok(fs.existsSync(path.join(bundle, 'app.asar')), 'Packaged app.asar is required.');
  fs.mkdirSync(base, { recursive: true });
  const directory = fs.mkdtempSync(path.join(base, prefix));
  console.log('RELEASE_EVIDENCE ' + directory);
  const env = { ...process.env, XGET_ACCEPT_DIR: directory, XGET_ACCEPT_BUNDLE: bundle, XGET_ACCEPT_URL: url, XGET_ACCEPT_PLAYLIST: playlist,
    XGET_ACCEPT_HEIGHT: height, XGET_ACCEPT_SUBTITLE: subtitle, XGET_ACCEPT_ONCE: once ? '1' : '' };
  delete env.ELECTRON_RUN_AS_NODE;
  for (const round of ['start', 'restart']) {
    const result = cp.spawnSync(require('electron'), [__filename, '--disable-gpu', '--no-sandbox'], {
      env: { ...env, XGET_ACCEPT_ROUND: round }, encoding: 'utf8', timeout: round === 'start' ? 360000 : 20000, windowsHide: true,
    });
    for (const line of (result.stdout || '').split(/\r?\n/)) if (line.startsWith('RELEASE_')) console.log(line);
    if (result.status !== 0 || !(result.stdout || '').includes('RELEASE_ROUND ' + round + ' PASS')) {
      if (result.error) console.error('RELEASE_PROCESS_ERROR ' + result.error.code);
      process.exitCode = 1;
      return;
    }
  }
}

function json(file, object) {
  fs.writeFileSync(file, JSON.stringify(object, null, 2));
}

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

async function packagedTest() {
  const { EventEmitter } = require('node:events');
  const Module = require('node:module');
  const electron = require('electron');
  const { app, BrowserWindow } = electron;
  const directory = process.env.XGET_ACCEPT_DIR;
  const bundle = process.env.XGET_ACCEPT_BUNDLE;
  const round = process.env.XGET_ACCEPT_ROUND;
  const liveUrl = process.env.XGET_ACCEPT_URL;
  const playlist = process.env.XGET_ACCEPT_PLAYLIST;
  const height = Number(process.env.XGET_ACCEPT_HEIGHT || 0);
  const subtitle = process.env.XGET_ACCEPT_SUBTITLE;
  const once = process.env.XGET_ACCEPT_ONCE === '1';
  assert.ok(directory && path.dirname(directory) === base && path.basename(directory).startsWith(prefix));
  assert.ok(bundle && ['start', 'restart'].includes(round) && isPublicSample(liveUrl) && isPublicSample(playlist));

  const entry = path.join(bundle, 'app.asar', 'main.js');
  const profile = path.join(directory, 'profile');
  const media = path.join(directory, 'downloads', 'XGetClone');
  const data = path.join(profile, 'XGetClone');
  const output = path.join(directory, 'result.json');
  const tools = path.join(bundle, 'resources', 'ffmpeg');
  const ffmpeg = path.join(tools, 'ffmpeg.exe');
  const ffprobe = path.join(tools, 'ffprobe.exe');
  fs.mkdirSync(media, { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  app.setPath('userData', profile);
  app.setPath('downloads', path.dirname(media));
  Object.defineProperty(app, 'isPackaged', { value: true });
  Object.defineProperty(process, 'resourcesPath', { value: bundle });
  if (round === 'start') {
    json(path.join(data, 'config.json'), {
      downloadDir: media, maxConcurrent: 1, useCookies: false, privacyMode: true,
      preferMp4: true, proxy: { enabled: false }, licenseServer: { enabled: false },
    });
  }

  const state = round === 'start' ? { publicMedia: Boolean(liveUrl), publicPlaylist: Boolean(playlist), version: '1.0.9', checks: {} } : JSON.parse(fs.readFileSync(output, 'utf8'));
  const source = path.join(directory, 'synthetic.mp4');
  const fixture = path.join(directory, 'synthetic-info.json');
  if (!liveUrl && round === 'start') {
    cp.execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=12',
      '-f', 'lavfi', '-i', 'sine=frequency=700:sample_rate=44100', '-t', '1', '-c:v', 'mpeg4', '-c:a', 'aac', source],
    { windowsHide: true, timeout: 15000 });
    json(fixture, { id: 'offline', title: 'Release fixture', extractor: 'generic', extractor_key: 'Generic', duration: 1,
      webpage_url: syntheticUrl, formats: [{ format_id: 'combined', url: pathToFileURL(source).href, ext: 'mp4', width: 160, height: 90, acodec: 'aac', vcodec: 'mpeg4' }] });
  }

  let heldSpawns = 0;
  let win;
  let located;
  let step = 'window';
  const failed = new Set();
  class TestWindow extends BrowserWindow {
    constructor(options) { super({ ...options, show: false }); win = this; }
  }

  function toolArgs(args) {
    return !liveUrl && args.at(-1) === syntheticUrl
      ? [...args.slice(0, -2), '--enable-file-urls', '--load-info-json', fixture]
      : args;
  }

  const moduleLoad = Module._load;
  Module._load = function (id, parent, ...rest) {
    if (parent?.filename === entry && id === 'electron') {
      return { ...electron, BrowserWindow: TestWindow, shell: { ...electron.shell, showItemInFolder(file) { located = file; } } };
    }
    if (id === 'child_process' && parent?.filename === entry) {
      return { ...cp, spawn(exe, args, options) {
        if (!liveUrl && args.at(-1).startsWith(holdUrl)) {
          assert.equal(path.dirname(options.cwd), fs.realpathSync.native(media));
          fs.writeFileSync(path.join(options.cwd, 'incomplete.part'), 'unfinished');
          heldSpawns++;
          const child = new EventEmitter();
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.kill = () => queueMicrotask(() => child.emit('close', null));
          queueMicrotask(() => child.emit('spawn'));
          return child;
        }
        return cp.spawn(exe, toolArgs(args), options);
      } };
    }
    if (!liveUrl && id === 'child_process' && parent?.filename === path.join(bundle, 'app.asar', 'src', 'main', 'ytdlp.js')) {
      return { ...cp, execFile: (exe, args, options, callback) => cp.execFile(exe, toolArgs(args), options, callback) };
    }
    return moduleLoad.call(this, id, parent, ...rest);
  };

  app.whenReady().then(() => {
    for (const session of [electron.session.defaultSession, electron.session.fromPartition('persist:xget-browser')]) {
      session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, done) => done({ cancel: true }));
    }
  });
  require(entry);

  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(fn, ms = 5000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const found = await fn();
      if (found) return found;
      await delay(100);
    }
    throw new Error('TIMEOUT');
  }

  function safeCode(code) { return typeof code === 'string' && /^[A-Z][A-Z_0-9]{0,63}$/.test(code) ? code : 'CHECK_FAILED'; }
  async function check(name, run) {
    step = name;
    try {
      state.checks[name] = { success: true, ...await run() };
      console.log('RELEASE_CHECK ' + name + ' PASS');
    } catch (error) {
      const code = safeCode(error.code || error.message);
      state.checks[name] = { success: false, code };
      failed.add(name);
      console.log('RELEASE_CHECK ' + name + ' ' + code);
    }
    json(output, state);
  }

  function probeAndDecode(file) {
    const probe = JSON.parse(cp.execFileSync(ffprobe, ['-v', 'error', '-show_entries', 'format=duration,size:stream=codec_type,codec_name,width,height', '-of', 'json', file], { windowsHide: true, timeout: 15000, encoding: 'utf8' }));
    const video = probe.streams.find(item => item.codec_type === 'video');
    const audio = probe.streams.find(item => item.codec_type === 'audio');
    assert.ok(video?.height && audio && Number(probe.format.duration) > 0);
    cp.execFileSync(ffmpeg, ['-hide_banner', '-v', 'error', '-xerror', '-i', file, '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-'],
      { windowsHide: true, timeout: liveUrl ? 90000 : 30000, stdio: ['ignore', 'pipe', 'pipe'] });
    return { width: video.width, height: video.height, videoCodec: video.codec_name, audioCodec: audio.codec_name,
      duration: Number(probe.format.duration), bytes: Number(probe.format.size), sha256: sha256(file), filename: path.basename(file), fullDecode: true };
  }

  try {
    await app.whenReady();
    await until(() => win && /index\.html$/.test(win.webContents.getURL()) && !win.webContents.isLoading(), 10000);
    const evaluate = sourceText => win.webContents.executeJavaScript(sourceText);
    const list = () => evaluate('window.api.download.list()');
    const call = (method, ...args) => evaluate('window.api.' + method + '(' + args.map(value => JSON.stringify(value)).join(',') + ')');
    if (round === 'restart') {
      await check('reopen_history', async () => {
        const rows = await list();
        for (const entry of state.artifacts || []) {
          const row = rows.find(item => item.taskId === entry.taskId);
          assert.equal(row.status, 'completed');
          assert.equal(sha256(row.artifacts[0].path), entry.sha256);
        }
        const interrupted = rows.filter(row => row.url.startsWith(holdUrl));
        if (!liveUrl) {
          assert.equal(interrupted.length, 3);
          assert.ok(interrupted.every(item => item.status === 'interrupted'));
          assert.equal(heldSpawns, 0);
          assert.equal(await call('download.retry', interrupted[0].taskId), true);
          await until(() => heldSpawns === 1);
          assert.equal(await call('download.remove', interrupted[0].taskId), true);
          await until(() => fs.readdirSync(media).every(name => !name.startsWith('.xget-stage-')));
        }
        return { completed: (state.artifacts || []).length, interrupted: interrupted.length };
      });
    } else {
      let first;
      const url = liveUrl || syntheticUrl;
      await check('download_and_collision', async () => {
        for (let i = 0; i < (once ? 1 : 2); i++) {
          const ids = new Set((await list()).map(row => row.taskId));
          await evaluate('window.xgetAnalyzeUrl(' + JSON.stringify(url) + ')');
          const modal = await evaluate(`({ open: document.querySelector('#parse-modal').classList.contains('show'), error: document.querySelector('#parse-error-code').textContent })`);
          if (!modal.open) throw new Error(modal.error.match(/[A-Z][A-Z_0-9]+/)?.[0] || 'PARSE_NOT_READY');
          const selectedHeight = liveUrl ? await evaluate(`(() => {
            const select = document.querySelector('.parse-formats select');
            const options = Array.from(select?.options || []);
            const wanted = ${height ? `[${height}]` : '[360, 480]'};
            for (const target of wanted) {
              const match = options.find(option => Number(/height=([0-9]+)/.exec(option.value)?.[1]) === target);
              if (match) { select.value = match.value; select.dispatchEvent(new Event('change', { bubbles: true })); return target; }
            }
            return 0;
          })()`) : 0;
          if (height && height !== selectedHeight) throw new Error('TEST_HEIGHT_UNAVAILABLE');
          if (subtitle) await evaluate(`document.querySelector('#parse-subtitle').value = ${JSON.stringify(subtitle)}`);
          await evaluate("document.querySelector('#parse-download').click()");
          const row = await until(async () => (await list()).find(item => !ids.has(item.taskId) && ['completed', 'failed'].includes(item.status)), liveUrl ? 130000 : 45000);
          if (row.status !== 'completed') throw new Error(safeCode(row.reason || row.code));
          assert.equal(row.artifacts.filter(item => item.kind === 'video').length, 1);
          const file = row.artifacts[0].path;
          assert.equal(path.dirname(file), fs.realpathSync.native(media));
          assert.equal((await call('download.locate', row.taskId, 0)).success, true);
          assert.equal(located, file);
          const verified = probeAndDecode(file);
          assert.equal(verified.height, row.artifacts[0].height);
          if (selectedHeight) assert.equal(verified.height, selectedHeight);
          if (subtitle) {
            verified.subtitleRequested = subtitle;
            verified.subtitleFiles = row.artifacts.filter(item => item.kind === 'subtitle').map(item => {
              assert.ok(fs.statSync(item.path).size > 0);
              return path.basename(item.path);
            });
            if (!verified.subtitleFiles.length) assert.ok(row.notice, 'Missing subtitles should be reported.');
          }
          if (!first) first = { ...verified, file };
          else {
            assert.notEqual(file, first.file);
            assert.equal(verified.height, first.height);
            if (!liveUrl) assert.equal(verified.sha256, first.sha256);
            assert.equal(sha256(first.file), first.sha256);
          }
          state.artifacts ||= [];
          state.artifacts.push({ taskId: row.taskId, ...verified });
        }
        return { outputs: state.artifacts.length, ...(once ? {} : { originalUnchanged: true }) };
      });

      if (first && !once) await check('conversion_collision', async () => {
        const converted = await call('converter.start', { input: first.file, outputDir: media, format: 'mp4' });
        assert.equal(converted.success, true);
        assert.notEqual(converted.output, first.file);
        assert.equal(sha256(first.file), first.sha256);
        return { output: probeAndDecode(converted.output), originalUnchanged: true };
      });

      await check('rename_and_cleanup', async () => {
        const scratch = path.join(directory, 'rename');
        const cache = path.join(data, 'cache');
        fs.mkdirSync(scratch);
        fs.writeFileSync(path.join(scratch, '01_sample.txt'), 'first');
        fs.writeFileSync(path.join(scratch, '02_sample.txt'), 'second');
        const operation = { type: 'index_remove' };
        const preview = await call('tools.renamePreview', scratch, operation);
        assert.ok(preview.success && preview.files.every(file => file.error));
        const collision = await call('tools.renameApply', scratch, operation, preview.files);
        assert.equal(collision.renamed, 0);
        assert.equal(fs.readFileSync(path.join(scratch, '01_sample.txt'), 'utf8'), 'first');
        fs.writeFileSync(path.join(cache, 'owned.cache'), 'cache');
        const scanned = await call('tools.cleanScan');
        assert.ok(scanned.success && scanned.categories.some(item => item.id === 'cache'));
        const cleanup = await call('tools.cleanRun', ['cache']);
        assert.ok(cleanup.success && !fs.existsSync(path.join(cache, 'owned.cache')));
        assert.equal(fs.readFileSync(path.join(scratch, '02_sample.txt'), 'utf8'), 'second');
        return { reportedRenameConflicts: preview.files.length, cacheBytesRemoved: cleanup.freed };
      });

      await check('batch_preview', async () => {
        await evaluate(`document.querySelector('#btn-batch').click(); document.querySelector('#batch-input').value = ${JSON.stringify(url + '\n' + url + '\n无效内容')}; document.querySelector('#batch-inspect').click();`);
        const rows = await evaluate("Array.from(document.querySelectorAll('#batch-preview li'), item => ({ title: item.textContent, disabled: item.querySelector('input').disabled }))");
        assert.equal(rows.length, 3);
        assert.equal(rows.filter(row => row.disabled).length, 2);
        await evaluate("document.querySelector('#batch-cancel').click()");
        return { rows: rows.length, disabled: 2 };
      });

      if (playlist) await check('public_playlist', async () => {
        const before = (await list()).length;
        const read = () => evaluate(`({
          busy: document.querySelector('#batch-inspect').disabled,
          rows: document.querySelectorAll('#batch-preview li').length,
          selected: document.querySelectorAll('#batch-preview input:checked').length,
          more: !document.querySelector('#batch-more').hidden
        })`);
        await evaluate(`document.querySelector('#btn-batch').click(); document.querySelector('#batch-playlist').click(); document.querySelector('#batch-input').value = ${JSON.stringify(playlist)}; document.querySelector('#batch-inspect').click();`);
        const firstPage = await until(async () => { const state = await read(); return !state.busy && state; }, 65000);
        assert.ok(firstPage.rows > 0 && firstPage.selected > 0);
        let finalPage = firstPage;
        if (firstPage.more) {
          await evaluate("document.querySelector('#batch-preview input:checked').click(); document.querySelector('#batch-more').click()");
          finalPage = await until(async () => { const state = await read(); return !state.busy && state.rows > firstPage.rows && state; }, 65000);
          assert.ok(finalPage.selected < finalPage.rows, 'Changing pages should preserve an unchecked entry.');
        }
        assert.equal((await list()).length, before);
        await evaluate("document.querySelector('#batch-cancel').click()");
        return { entries: finalPage.rows, firstPage: firstPage.rows, selected: finalPage.selected, more: finalPage.more };
      });

      if (!liveUrl) await check('queue_limit', async () => {
        for (let i = 0; i < 3; i++) assert.equal((await call('download.start', { url: holdUrl + i })).success, true);
        await until(() => heldSpawns === 1);
        const statuses = (await list()).filter(row => row.url.startsWith(holdUrl)).map(row => row.status).sort();
        assert.deepEqual(statuses, ['downloading', 'waiting', 'waiting']);
        return { concurrent: heldSpawns, waiting: 2 };
      });
    }
  } catch (error) {
    failed.add(step);
    state.checks[step] = { success: false, code: safeCode(error.code || error.message) };
    console.log('RELEASE_CHECK ' + step + ' ' + state.checks[step].code);
  } finally {
    state.success = Object.values(state.checks).every(check => check.success);
    json(output, state);
    console.log('RELEASE_ROUND ' + round + ' ' + (failed.size ? 'FAILED' : 'PASS'));
    process.exitCode = failed.size ? 1 : 0;
    app.quit();
  }
}

if (!process.versions.electron) launcher();
else packagedTest().catch(error => { console.log('RELEASE_FATAL ' + (error.code || error.name)); require('electron').app.exit(1); });
