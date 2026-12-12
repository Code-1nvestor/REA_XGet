const { app, BrowserWindow, ipcMain, session } = require('electron');
const path = require('path');
const assert = require('assert/strict');
const profile = process.env.XGET_TEST_PROFILE;
if (!profile) throw new Error('Use node tests/run_parse_ui.js to isolate the test profile');
app.setPath('userData', profile);
app.disableHardwareAcceleration();
let mode = 'locked', calls = 0, downloads = [];
const title = '测试视频" data-injected="yes"><span>unsafe</span>';
const converter = {
  taskId: 'conv-test', revision: 2, status: 'paused', progress: 0,
  options: { jobId: 'conv-job', input: path.join(profile, 'clip.mp4') },
};
let download;
const config = { theme: 'white', language: 'zh', downloadDir: profile, maxConcurrent: 1, speedLimit: 'unlimited', cookieBrowser: 'chrome', useCookies: true };
for (const [channel, callback] of Object.entries({
  'config:get': () => config,
  'config:set': (e, patch) => Object.assign(config, patch),
  'tools:check': () => ({ ytDlp: true, node: true }),
  'license:get': () => ({ level: 'free', dailyCount: 0, freeLimits: { dailyDownloads: 5 } }),
  'floatball:getState': () => false,
  'browser:getMedia': () => [],
  'converter:list': () => [converter],
  'converter:resume': (event, id) => {
    assert.equal(id, converter.taskId);
    event.sender.send('converter:status', { ...converter, status: 'converting', revision: 3 });
    return true;
  },
  'download:list': () => [],
  'download:start': (event, opts) => {
    downloads.push(opts);
    const taskId = 'ui_' + downloads.length;
    const task = { taskId, options: { ...opts, downloadDir: profile }, revision: 1, status: 'waiting', progress: 0 };
    // The status event can arrive before the IPC reply.
    download = { ...task, revision: 2, status: 'downloading' };
    event.sender.send('download:status', download);
    return { success: true, taskId, task };
  },
  ...Object.fromEntries(Object.entries({ pause: 'paused', resume: 'failed', retry: 'checking' }).map(([action, status]) => [
    'download:' + action, (event, id) => {
      assert.equal(id, download.taskId);
      download = { ...download, revision: download.revision + 1, status };
      event.sender.send('download:status', download);
      return true;
    },
  ])),
  'ytdlp:parse': async () => {
    calls++;
    await new Promise(resolve => setTimeout(resolve, 80));
    if (mode === 'throw') throw new Error('Simulated IPC failure');
    if (mode === 'success') return { success: true, infos: [{ title, thumbnail: 'file:///unsafe.jpg', duration: 188, formats: [
      { height: 2160, ext: 'webm', vcodec: 'vp9', acodec: 'none' },
      { ext: 'm4a', vcodec: 'none', acodec: 'aac' },
      { height: 1080, ext: 'mp4', vcodec: 'h264', acodec: 'aac' },
    ] }] };
    return { success: false, code: 'COOKIE_LOCKED', error: '浏览器 Cookie 被占用', action: '请完全退出 Chrome，再重试。<img src=x onerror=alert(1)>' };
  },
})) ipcMain.handle(channel, callback);

app.whenReady().then(async () => {
  // No external pages, accounts, downloads, personal config or license files are used.
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => callback({ cancel: true }));
  const win = new BrowserWindow({ show: false, width: 1000, height: 760, webPreferences: { preload: path.resolve(__dirname, '..', 'preload.js'), contextIsolation: true, nodeIntegration: false, webviewTag: true } });
  try {
    await win.loadFile(path.resolve(__dirname, '..', 'src/renderer/index.html'));
    const evaluate = code => win.webContents.executeJavaScript(code);
    async function waitFor(selector) {
      for (let n = 0; n < 100; n++) {
        if (await evaluate('!!document.querySelector(' + JSON.stringify(selector) + ')')) return;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.fail('Missing UI element ' + selector);
    }
    await waitFor('.conv-item [data-act=resume]');
    await evaluate("document.querySelector('.conv-item [data-act=resume]').click()");
    await waitFor('.conv-status.converting');
    await evaluate("Promise.all([window.xgetAnalyzeUrl('https://example.com/video'), window.xgetAnalyzeUrl('https://example.com/video')])");
    assert.equal(calls, 1, 'Duplicate clicks must not issue another request');
    let state = await evaluate(`({ visible: !document.querySelector('#parse-error').hidden, code: document.querySelector('#parse-error-code').textContent, injected: !!document.querySelector('#parse-error img'), enabled: !document.querySelector('#btn-analyze').disabled })`);
    assert.equal(state.visible, true); assert.equal(state.code, '错误编号：COOKIE_LOCKED'); assert.equal(state.injected, false); assert.equal(state.enabled, true);
    await evaluate("document.querySelector('#parse-error-settings').click()");
    assert.equal(await evaluate("document.querySelector('#settings-modal').classList.contains('show')"), true);
    await new Promise(resolve => setTimeout(resolve, 2700));
    assert.equal(await evaluate("document.querySelector('#parse-error').hidden"), false, 'Error must outlast the old toast timeout');
    mode = 'throw';
    await evaluate("window.xgetAnalyzeUrl('https://example.com/video')");
    assert.equal(await evaluate("document.querySelector('#parse-error-code').textContent"), '错误编号：APP_REQUEST_FAILED');
    mode = 'success';
    await evaluate("window.xgetAnalyzeUrl('https://example.com/video')");
    assert.equal(await evaluate("document.querySelector('#parse-modal').classList.contains('show') && document.querySelector('#parse-error').hidden"), true);
    assert.match(await evaluate("document.querySelector('#parse-content').textContent"), /测试视频/);
    assert.equal(await evaluate("document.querySelector('.parse-formats select').value"), 'bestvideo[height=2160]+bestaudio/best[height=2160][acodec!=none][vcodec!=none]');
    assert.match(await evaluate("document.querySelector('.parse-formats select').selectedOptions[0].textContent"), /2160p/);
    assert.equal(await evaluate("document.querySelector('.parse-formats select').selectedOptions[0].textContent.includes('webm')"), false);
    await evaluate("document.querySelector('#parse-subtitle').value = 'en'; document.querySelector('#parse-download').click()");
    await waitFor('.dl-status.downloading');
    assert.equal(downloads[0].subtitleMode, 'subtitle');
    assert.equal(downloads[0].subtitleLang, 'en');
    assert.equal(await evaluate("document.querySelectorAll('.dl-item').length"), 1);
    assert.equal(await evaluate("document.querySelector('.dl-title').title"), title);
    assert.equal(await evaluate("!!document.querySelector('[data-injected],.dl-item img,.parse-video-info img')"), false);
    for (const [action, status] of [['pause', 'paused'], ['resume', 'failed'], ['retry', 'checking']]) {
      await evaluate("document.querySelector('.dl-item [data-action=" + action + "]').click()");
      await waitFor('.dl-status.' + status);
    }
    assert.equal(downloads[0].format, 'bestvideo[height=2160]+bestaudio/best[height=2160][acodec!=none][vcodec!=none]');
    await evaluate("document.querySelector('#oc-quality').value = 'best[height<=2160]'; document.querySelector('#oc-save').click(); window.xgetAnalyzeUrl('https://example.com/video')");
    assert.equal(downloads[1].format, 'bestvideo[height=2160]+bestaudio/best[height=2160][acodec!=none][vcodec!=none]');
    console.log('PASS UI: parse errors, presets, subtitles, safe metadata, restore, pause, resume and retry');
    win.destroy();
    app.exit(0);
  } catch (error) {
    console.error(error.message);
    win.destroy();
    app.exit(1);
  }
});
