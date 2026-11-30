const { app, BrowserWindow, ipcMain, session } = require('electron');
const path = require('path');
const assert = require('assert/strict');
const { classifyError } = require('../src/main/ytdlp');
const profile = process.env.XGET_TEST_PROFILE;
if (!profile) throw new Error('Use node tests/run_parse_ui.js to isolate the test profile');
app.setPath('userData', profile);
app.disableHardwareAcceleration();
let mode = 'locked', calls = 0, downloads = [];
const located = [];
const playlistOffsets = [];
let finishPlaylistPage;
const task = (taskId, extra = {}) => ({
  taskId, status: 'waiting', progress: 0, title: '测试任务', url: 'https://example.com/video',
  createdAt: Date.now(), artifacts: [], ...extra,
});
const config = { theme: 'white', language: 'zh', downloadDir: profile, maxConcurrent: 1, speedLimit: 'unlimited', cookieBrowser: 'chrome', useCookies: true };
for (const [channel, callback] of Object.entries({
  'config:get': () => config,
  'browser:getMedia': () => [],
  'config:set': (e, patch) => Object.assign(config, patch),
  'tools:check': () => ({ ytDlp: true, node: true }),
  'license:get': () => ({ level: 'free', dailyCount: 0, freeLimits: { dailyDownloads: 5 } }),
  'floatball:getState': () => false,
  'browserAuth:status': () => ({ connected: true, authorized: true }),
  'download:list': () => [
    task('interrupted', { title: '上次退出的下载', status: 'interrupted' }),
    task('completed', { status: 'completed', artifacts: [{ path: path.join(profile, '旧目录', '成品.mkv'), kind: 'video', format: 'mkv', height: 2160 }] }),
  ],
  'download:start': (event, opts) => {
    downloads.push(opts);
    const taskId = 'ui_' + downloads.length;
    const queued = task(taskId, { url: opts.url, title: opts.title || opts.url });
    event.sender.send('download:change', { kind: 'upsert', task: task(taskId, { ...queued, status: 'preparing' }) });
    return { success: true, taskId, task: queued };
  },
  'download:locate': (event, taskId, index) => { located.push([taskId, index]); return { success: true }; },
  'download:remove': (event, taskId) => {
    event.sender.send('download:change', { kind: 'remove', task: task(taskId) });
    return true;
  },
  'download:retry': (event, taskId) => {
    event.sender.send('download:change', { kind: 'upsert', task: task(taskId) });
    return true;
  },
  'download:previewPlaylist': (event, url, offset) => {
    playlistOffsets.push(offset);
    if (offset === 0) return { success: true, nextOffset: 200, items: [
      { url: 'https://example.com/playlist-first', title: '列表第一项', playlistPosition: 3 },
      { url: 'https://example.com/playlist-second', title: '列表第二项', playlistPosition: 9 },
    ] };
    return new Promise(resolve => {
      finishPlaylistPage = () => resolve({ success: true, items: [
        { url: 'https://example.com/playlist-first#later', title: '第二页重复项', playlistPosition: 202 },
        { url: 'https://example.com/playlist-third', title: '列表第三项', playlistPosition: 203 },
      ] });
    });
  },
  'ytdlp:parse': async () => {
    calls++;
    await new Promise(resolve => setTimeout(resolve, 80));
    if (mode === 'throw') throw new Error('Simulated IPC failure');
    if (mode === 'verification' || mode === 'no-formats') {
      const stderr = mode === 'verification' ? 'Sign in to confirm you are not a bot.\nRequested format is not available.' : 'No video formats found!';
      return classifyError(new Error('exit 1'), stderr, { ...config, cookieSource: 'extension' });
    }
    if (mode === 'success') return { success: true, infos: [{ title: '测试视频', duration: 188, formats: [
      { height: 2160, ext: 'webm', vcodec: 'vp9', acodec: 'none' },
      { ext: 'm4a', vcodec: 'none', acodec: 'aac' },
      { height: 1080, ext: 'mp4', vcodec: 'h264', acodec: 'aac' },
    ] }] };
    return { success: false, code: 'COOKIE_LOCKED', error: '浏览器 Cookie 被占用', action: '请完全退出 Chrome，再重试。<img src=x onerror=alert(1)>' };
  },
})) ipcMain.handle(channel, callback);

app.whenReady().then(async () => {
  // No external pages, accounts, downloads, personal config or license files are used.
  for (const isolatedSession of [session.defaultSession, session.fromPartition('persist:xget-browser')]) {
    isolatedSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => callback({ cancel: true }));
  }
  const win = new BrowserWindow({ show: false, width: 900, height: 600, webPreferences: { preload: path.resolve(__dirname, '..', 'preload.js'), contextIsolation: true, nodeIntegration: false, webviewTag: true, backgroundThrottling: false } });
  try {
    await win.loadFile(path.resolve(__dirname, '..', 'src/renderer/index.html'));
    await require('./browser_layout')(win);
    const evaluate = code => win.webContents.executeJavaScript(code);
    async function waitFor(expression) {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (await evaluate(expression)) return;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.fail('UI did not reach expected state: ' + expression);
    }
    await waitFor(`document.querySelector('[data-id="interrupted"] .dl-status')?.textContent === '上次中断'`);
    assert.match(await evaluate(`document.querySelector('[data-id="completed"]').textContent`), /成品\.mkv · 视频 · 2160p · MKV/);
    await evaluate(`document.querySelector('[data-id="completed"] [data-action="locate"]').click()`);
    assert.deepEqual(located, [['completed', 0]]);
    await evaluate(`document.querySelector('[data-id="interrupted"] [data-action="retry"]').click()`);
    await waitFor(`document.querySelector('[data-id="interrupted"] .dl-status')?.textContent === '排队中'`);
    await evaluate("Promise.all([window.xgetAnalyzeUrl('https://example.com/video'), window.xgetAnalyzeUrl('https://example.com/video')])");
    assert.equal(calls, 1, 'Duplicate clicks must not issue another request');
    let state = await evaluate(`({ visible: !document.querySelector('#parse-error').hidden, code: document.querySelector('#parse-error-code').textContent, injected: !!document.querySelector('#parse-error img'), enabled: !document.querySelector('#btn-analyze').disabled })`);
    assert.equal(state.visible, true); assert.equal(state.code, '错误编号：COOKIE_LOCKED'); assert.equal(state.injected, false); assert.equal(state.enabled, true);
    await evaluate("document.querySelector('#parse-error-settings').click()");
    assert.equal(await evaluate("document.querySelector('#settings-modal').classList.contains('show')"), true);
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.match(await evaluate("document.querySelector('#browser-auth-status').textContent"), /已连接且已授权/);
    assert.equal(await evaluate("document.querySelector('#set-cookie-source').value"), 'extension');
    await evaluate("document.querySelector('#settings-modal').click()");
    await new Promise(resolve => setTimeout(resolve, 2700));
    assert.equal(await evaluate("document.querySelector('#parse-error').hidden"), false, 'Error must outlast the old toast timeout');
    mode = 'throw';
    await evaluate("window.xgetAnalyzeUrl('https://example.com/video')");
    assert.equal(await evaluate("document.querySelector('#parse-error-code').textContent"), '错误编号：APP_REQUEST_FAILED');
    for (const [scenario, code, message] of [
      ['verification', 'SESSION_REAUTH_REQUIRED', /网站要求登录或验证/],
      ['no-formats', 'NO_MEDIA_FORMATS', /可下载的音视频格式/],
    ]) {
      mode = scenario;
      await evaluate("window.xgetAnalyzeUrl('https://example.com/video')");
      assert.equal(await evaluate("document.querySelector('#parse-error-code').textContent"), '错误编号：' + code);
      assert.match(await evaluate("document.querySelector('#parse-error-message').textContent"), message);
      assert.doesNotMatch(await evaluate("document.querySelector('#parse-error-action').textContent"), /其他画质/);
      assert.equal(await evaluate("!document.querySelector('#parse-error').hidden && !document.querySelector('#parse-modal').classList.contains('show')"), true);
      assert.equal(downloads.length, 0);
    }
    mode = 'success';
    await evaluate("window.xgetAnalyzeUrl('https://example.com/video')");
    assert.equal(await evaluate("document.querySelector('#parse-modal').classList.contains('show') && document.querySelector('#parse-error').hidden"), true);
    assert.match(await evaluate("document.querySelector('#parse-content').textContent"), /测试视频/);
    assert.equal(await evaluate("document.querySelector('.parse-formats select').value"), 'bestvideo[height=2160]+bestaudio/best[height=2160][acodec!=none][vcodec!=none]');
    assert.match(await evaluate("document.querySelector('.parse-formats select').selectedOptions[0].textContent"), /2160p/);
    assert.equal(await evaluate("document.querySelector('.parse-formats select').selectedOptions[0].textContent.includes('webm')"), false);
    await evaluate("document.querySelector('#parse-subtitle').value = 'zh'; document.querySelector('#parse-download').click()");
    assert.equal(downloads[0].format, 'bestvideo[height=2160]+bestaudio/best[height=2160][acodec!=none][vcodec!=none]');
    assert.equal(downloads[0].subtitleMode, 'subtitle');
    assert.equal(downloads[0].subtitleLang, 'zh');
    await waitFor(`document.querySelector('[data-id="ui_1"] .dl-status')?.textContent === '准备中'`);
    const speedRow = '[data-id="ui_1"]';
    for (const [speedBytesPerSecond, label] of [
      [null, ''], [0, '0 KB/s'], [1, '<0.01 KB/s'], [512 * 1024, '512 KB/s'],
      [1023.99 * 1024, '1023.99 KB/s'], [1024 ** 2 - 1, '1 MB/s'], [1024 ** 2, '1 MB/s'],
      [2.5 * 1024 ** 2, '2.5 MB/s'], [1023.99 * 1024 ** 2, '1023.99 MB/s'],
      [1024 ** 3 - 1, '1 GB/s'], [1024 ** 3, '1 GB/s'], [1.25 * 1024 ** 3, '1.25 GB/s'], [null, ''],
    ]) {
      win.webContents.send('download:change', { kind: 'upsert', task: task('ui_1', { status: 'downloading', progress: 25, speedBytesPerSecond }) });
      await waitFor(`document.querySelector('${speedRow} .dl-speed')?.textContent === ${JSON.stringify(label)}`);
      assert.equal(await evaluate(`document.querySelector('${speedRow} .dl-percent').textContent`), '25.0%');
    }
    await evaluate("document.querySelector('#oc-quality').value = 'best[height<=2160]'; document.querySelector('#oc-save').click(); window.xgetAnalyzeUrl('https://example.com/video')");
    assert.equal(downloads[1].format, 'bestvideo[height=2160]+bestaudio/best[height=2160][acodec!=none][vcodec!=none]');
    win.webContents.send('download:change', { kind: 'upsert', task: task('ui_1', { status: 'failed', code: 'SESSION_REAUTH_REQUIRED', error: '登录状态已失效或网站要求重新验证', action: '保持 Chrome 打开，在 YouTube 登录并在扩展中重新授权。' }) });
    await waitFor(`document.querySelector('[data-id="ui_1"] .dl-detail-error')?.textContent.includes('保持 Chrome 打开')`);
    assert.equal(await evaluate(`document.querySelector('${speedRow} .dl-speed') === null`), true);
    await evaluate(`document.querySelector('[data-id="ui_2"] [data-action="remove"]').click()`);
    await waitFor(`!document.querySelector('[data-id="ui_2"]')`);

    await evaluate(String.raw`
      document.querySelector('#btn-batch').click();
      document.querySelector('#batch-input').value = 'https://www.youtube.com/watch?v=abcdefghijk&list=example\nhttps://youtu.be/abcdefghijk\n不是链接\nhttps://example.com/watch';
      document.querySelector('#batch-inspect').click();
    `);
    assert.deepEqual(playlistOffsets, []);
    assert.equal(downloads.length, 2, 'Preview must never enqueue');
    assert.equal(await evaluate(`document.querySelectorAll('.batch-row').length`), 4);
    assert.match(await evaluate(`document.querySelector('#batch-preview').textContent`), /重复.*不是有效/s);
    await evaluate(`document.querySelectorAll('#batch-preview input')[3].click(); document.querySelector('#batch-start').click()`);
    await waitFor(`!document.querySelector('#batch-modal').classList.contains('show')`);
    assert.equal(downloads.length, 3);
    assert.equal(downloads[2].url, 'https://www.youtube.com/watch?v=abcdefghijk&list=example');
    assert.equal(downloads[2].playlistPosition, undefined);

    await evaluate(`
      document.querySelector('#btn-batch').click();
      document.querySelector('#batch-playlist').click();
      document.querySelector('#batch-number').click();
      document.querySelector('#batch-input').value = 'https://www.youtube.com/playlist?list=example';
      document.querySelector('#batch-inspect').click();
    `);
    await waitFor(`document.querySelectorAll('#batch-preview input').length === 2`);
    assert.deepEqual(playlistOffsets, [0]);
    assert.equal(downloads.length, 3);
    assert.equal(await evaluate(`document.querySelector('#batch-modal .parse-dialog').scrollWidth <= document.querySelector('#batch-modal .parse-dialog').clientWidth`), true);
    assert.equal(await evaluate(`document.querySelector('.dl-toolbar').scrollWidth <= document.querySelector('.dl-toolbar').clientWidth`), true);
    await evaluate(`document.querySelector('#batch-preview input').click(); document.querySelector('#batch-more').click()`);
    assert.equal(await evaluate(`document.querySelector('#batch-more').disabled && document.querySelector('#batch-start').disabled`), true);
    assert.deepEqual(playlistOffsets, [0, 200]);
    finishPlaylistPage();
    await waitFor(`document.querySelectorAll('#batch-preview input').length === 4`);
    assert.equal(await evaluate(`document.querySelector('#batch-more').hidden`), true);
    assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('#batch-preview input'), input => [input.checked, input.disabled])`),
      [[false, false], [true, false], [false, true], [true, false]]);
    await evaluate(`document.querySelectorAll('#batch-preview input')[3].click(); document.querySelector('#batch-start').click()`);
    await waitFor(`!document.querySelector('#batch-modal').classList.contains('show')`);
    assert.equal(downloads.length, 4);
    assert.equal(downloads[3].url, 'https://example.com/playlist-second');
    assert.equal(downloads[3].playlistPosition, 9);
    await evaluate(`document.querySelector('#btn-batch').click()`);
    assert.equal(await evaluate(`document.querySelector('#batch-single').checked && !document.querySelector('#batch-number').checked`), true);
    await evaluate(`document.querySelector('#batch-cancel').click(); window.xgetAnalyzeUrl('https://www.youtube.com/playlist?list=example')`);
    assert.equal(await evaluate(`document.querySelector('#batch-playlist').checked && document.querySelector('#batch-start').disabled`), true);
    assert.deepEqual(playlistOffsets, [0, 200], 'A playlist URL opens the explicit preview without fetching or enqueuing automatically');
    console.log('PASS UI: parse, exact 4K, subtitles, restored tasks, queue events, file location, and selected batch/playlist items');
    win.destroy();
    app.exit(0);
  } catch (error) {
    console.error(error.message);
    win.destroy();
    app.exit(1);
  }
});
