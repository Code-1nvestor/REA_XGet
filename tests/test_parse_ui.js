const { app, BrowserWindow, ipcMain, session } = require('electron');
const path = require('path');
const assert = require('assert/strict');
const profile = process.env.XGET_TEST_PROFILE;
if (!profile) throw new Error('Use node tests/run_parse_ui.js to isolate the test profile');
app.setPath('userData', profile);
app.disableHardwareAcceleration();
let mode = 'locked', calls = 0, downloads = [];
const config = { theme: 'white', language: 'zh', downloadDir: profile, maxConcurrent: 1, speedLimit: 'unlimited', cookieBrowser: 'chrome', useCookies: true };
for (const [channel, callback] of Object.entries({
  'config:get': () => config,
  'browser:getMedia': () => [],
  'config:set': (e, patch) => Object.assign(config, patch),
  'tools:check': () => ({ ytDlp: true, node: true }),
  'license:get': () => ({ level: 'free', dailyCount: 0, freeLimits: { dailyDownloads: 5 } }),
  'floatball:getState': () => false,
  'browserAuth:status': () => ({ connected: true, authorized: true }),
  'download:start': (event, opts) => { downloads.push(opts); return { success: true, taskId: 'ui_' + downloads.length }; },
  'ytdlp:parse': async () => {
    calls++;
    await new Promise(resolve => setTimeout(resolve, 80));
    if (mode === 'throw') throw new Error('Simulated IPC failure');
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
  const win = new BrowserWindow({ show: false, width: 1000, height: 760, webPreferences: { preload: path.resolve(__dirname, '..', 'preload.js'), contextIsolation: true, nodeIntegration: false, webviewTag: true } });
  try {
    await win.loadFile(path.resolve(__dirname, '..', 'src/renderer/index.html'));
    await require('./browser_layout')(win);
    const evaluate = code => win.webContents.executeJavaScript(code);
    await evaluate("Promise.all([window.xgetAnalyzeUrl('https://example.com/video'), window.xgetAnalyzeUrl('https://example.com/video')])");
    assert.equal(calls, 1, 'Duplicate clicks must not issue another request');
    let state = await evaluate(`({ visible: !document.querySelector('#parse-error').hidden, code: document.querySelector('#parse-error-code').textContent, injected: !!document.querySelector('#parse-error img'), enabled: !document.querySelector('#btn-analyze').disabled })`);
    assert.equal(state.visible, true); assert.equal(state.code, '错误编号：COOKIE_LOCKED'); assert.equal(state.injected, false); assert.equal(state.enabled, true);
    await evaluate("document.querySelector('#parse-error-settings').click()");
    assert.equal(await evaluate("document.querySelector('#settings-modal').classList.contains('show')"), true);
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.match(await evaluate("document.querySelector('#browser-auth-status').textContent"), /已连接且已授权/);
    assert.equal(await evaluate("document.querySelector('#set-cookie-source').value"), 'extension');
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
    await evaluate("document.querySelector('#parse-download').click()");
    assert.equal(downloads[0].format, 'bestvideo[height=2160]+bestaudio/best[height=2160][acodec!=none][vcodec!=none]');
    await evaluate("document.querySelector('#oc-quality').value = 'best[height<=2160]'; document.querySelector('#oc-save').click(); window.xgetAnalyzeUrl('https://example.com/video')");
    assert.equal(downloads[1].format, 'bestvideo[height=2160]+bestaudio/best[height=2160][acodec!=none][vcodec!=none]');
    win.webContents.send('download:status', { taskId: 'ui_1', status: 'failed', code: 'SESSION_REAUTH_REQUIRED', error: '登录状态已失效或网站要求重新验证', action: '保持 Chrome 打开，在 YouTube 登录并在扩展中重新授权。' });
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.match(await evaluate("document.querySelector('#parse-error-action').textContent"), /保持 Chrome 打开/);
    assert.equal(await evaluate("document.querySelector('#parse-error').hidden"), false);
    console.log('PASS UI: parse errors/recovery, exact 4K selection, parse-download IPC, one-click presets');
    win.destroy();
    app.exit(0);
  } catch (error) {
    console.error(error.message);
    win.destroy();
    app.exit(1);
  }
});
