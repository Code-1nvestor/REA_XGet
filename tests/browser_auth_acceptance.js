// Opt-in, visible acceptance of the built application with a separate app profile.
// The user must manually load/authorize the Chrome extension. Never log Cookie values.
'use strict';
const electron = require('electron');
const { app, BrowserWindow } = electron;
const fs = require('fs');
const path = require('path');
const Module = require('module');
const cp = require('child_process');
const assert = require('assert/strict');
const bundle = process.env.XGET_AUTH_BUNDLE;
const dir = process.env.XGET_AUTH_DIRECTORY;
if (!bundle || !dir || !path.basename(dir).startsWith('browser-auth-1.0.3-')) throw new Error('Use run_browser_auth_acceptance.js --live');
const profile = path.join(dir, 'profile');
const downloads = path.join(dir, 'downloads');
const data = path.join(profile, 'XGetClone');
fs.mkdirSync(data, { recursive: true }); fs.mkdirSync(downloads);
app.setPath('userData', profile); app.setPath('downloads', downloads);
fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ useCookies: true, cookieBrowser: 'chrome', cookieSource: 'extension', privacyMode: false, preferMp4: true, downloadDir: downloads, cacheDir: path.join(profile, 'cache'), proxy: { enabled: false }, licenseServer: { enabled: false } }));
Object.defineProperty(app, 'isPackaged', { value: true });
Object.defineProperty(process, 'resourcesPath', { value: bundle });
const trace = { statuses: [], extensionDownloads: 0, databaseReads: 0, chromeSamples: [] };
let lastConnection = '';
function reportState(connection = null) {
  const safe = connection && { available: !!connection.available, connected: !!connection.connected, authorized: !!connection.authorized, needsReauth: !!connection.needsReauth, protocolMismatch: !!connection.protocolMismatch, instanceId: /^[a-f0-9]{8}$/.test(connection.instanceId || '') ? connection.instanceId : '' };
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ stage, processId: process.pid, connection: safe, updatedAt: new Date().toISOString() }, null, 2));
  const key = JSON.stringify({ stage, connection: safe });
  if (key !== lastConnection) { console.log('BROWSER_AUTH_STATE ' + key); lastConnection = key; }
}
const load = Module._load;
let win, downloader, stage = 'initializing';
class AcceptanceWindow extends BrowserWindow {
  constructor(options) {
    super({ ...options, title: 'XGet 1.0.3 — Chrome 实时授权验收' }); win = this;
    this.on('page-title-updated', event => event.preventDefault());
    const send = this.webContents.send.bind(this.webContents);
    this.webContents.send = (channel, message) => {
      if (channel === 'download:status') trace.statuses.push({ status: message.status, code: message.code });
      return send(channel, message);
    };
  }
}
Module._load = function (id, parent, isMain) {
  if (parent?.filename === path.join(bundle, 'app.asar', 'main.js')) {
    if (id === 'electron') return { ...electron, BrowserWindow: AcceptanceWindow };
    if (id === 'child_process') return { ...cp, spawn(exe, args, options) {
      if (args.includes('--cookies-from-browser')) trace.databaseReads++;
      if (args.includes('--cookies')) trace.extensionDownloads++;
      downloader = cp.spawn(exe, args, options); return downloader;
    } };
  }
  return load.call(this, id, parent, isMain);
};
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const stopWatcher = setInterval(() => {
  if (fs.existsSync(path.join(dir, 'stop-request'))) { clearInterval(stopWatcher); app.quit(); }
}, 1000);
app.on('will-quit', () => clearInterval(stopWatcher));
function chromeCount() {
  const output = cp.execFileSync('powershell.exe', ['-NoProfile', '-Command', '@(Get-Process chrome -ErrorAction SilentlyContinue).Count'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  const count = Number(output.trim()); assert.ok(count > 0, 'Chrome must remain open'); trace.chromeSamples.push(count); return count;
}
require(path.join(bundle, 'app.asar', 'main.js'));
app.whenReady().then(async () => {
  try {
    for (let i = 0; !win && i < 100; i++) await delay(50);
    assert.ok(win);
    if (win.webContents.isLoading()) await new Promise(resolve => win.webContents.once('did-finish-load', resolve));
    const evaluate = code => win.webContents.executeJavaScript(code);
    stage = 'installing-helper';
    const installed = await evaluate('window.api.browserAuth.install()');
    assert.equal(installed.success, true, installed.code);
    win.show(); win.focus();
    await evaluate('window.openSettings()');
    stage = 'waiting-for-user-authorization';
    console.log('BROWSER_AUTH_READY ' + JSON.stringify({ extensionDirectory: path.join(bundle, 'resources/chrome-extension'), profile, directory: dir }));
    const deadline = Date.now() + 30 * 60 * 1000;
    let status;
    while (Date.now() < deadline) {
      status = await evaluate('window.api.browserAuth.status()');
      reportState(status);
      if (status.connected && status.authorized) break;
      await delay(1500);
    }
    assert.equal(status?.authorized, true, 'Manual extension authorization not completed');
    chromeCount(); stage = 'parsing'; console.log('BROWSER_AUTH_STAGE parsing');
    reportState(status);
    await evaluate("document.querySelector('#settings-modal').classList.remove('show'); window.xgetAnalyzeUrl('https://www.youtube.com/watch?v=8qwNyRDl-UY')");
    const selection = await evaluate(`({ visible: document.querySelector('#parse-modal').classList.contains('show'), selector: document.querySelector('.parse-formats select')?.value, code: document.querySelector('#parse-error-code').textContent })`);
    if (!selection.visible) {
      const code = selection.code.match(/[A-Z][A-Z_]+/)?.[0] || 'PARSE_FAILED';
      throw Object.assign(new Error(code), { code });
    }
    assert.equal(selection.visible, true, selection.code);
    assert.match(selection.selector, /height=2160/);
    chromeCount(); stage = 'downloading'; console.log('BROWSER_AUTH_STAGE downloading');
    reportState(status);
    await evaluate("document.querySelector('#parse-download').click()");
    const end = Date.now() + 15 * 60 * 1000;
    let nextSample = Date.now();
    while (!['completed', 'failed'].includes(trace.statuses.at(-1)?.status) && Date.now() < end) {
      if (Date.now() >= nextSample) { chromeCount(); nextSample = Date.now() + 15000; console.log('BROWSER_AUTH_STAGE downloading'); }
      await delay(1000);
    }
    assert.equal(trace.statuses.at(-1)?.status, 'completed', trace.statuses.at(-1)?.code || 'Download timeout');
    chromeCount(); assert.equal(trace.databaseReads, 0); assert.equal(trace.extensionDownloads, 1);
    stage = 'checking-media';
    reportState(status);
    const files = fs.readdirSync(downloads).filter(name => /\.(mp4|webm|mkv)$/.test(name)); assert.equal(files.length, 1);
    const file = path.join(downloads, files[0]);
    const metadata = JSON.parse(cp.execFileSync(path.join(bundle, 'resources/ffmpeg/ffprobe.exe'), ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width,height:format=duration,size', '-of', 'json', file], { encoding: 'utf8', windowsHide: true }));
    assert.equal(metadata.streams.find(s => s.codec_type === 'video')?.height, 2160);
    assert.ok(metadata.streams.some(s => s.codec_type === 'audio'));
    cp.execFileSync(path.join(bundle, 'resources/ffmpeg/ffmpeg.exe'), ['-hide_banner', '-v', 'error', '-xerror', '-i', file, '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-'], { timeout: 300000, windowsHide: true });
    fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ success: true, trace, metadata, fullDecodePassed: true, ordinaryConfigChanged: false, nativeHostRegisteredForThisProfile: true }, null, 2));
    console.log('BROWSER_AUTH_PASS ' + JSON.stringify({ height: 2160, chromeSamples: trace.chromeSamples.length, fullDecodePassed: true }));
    stage = 'passed'; reportState(status);
    // Keep the visible application available for user inspection. Close it normally to clean up the bridge.
  } catch (error) {
    const code = /^[A-Z_]+$/.test(error.message || '') ? error.message : error.code || error.name;
    if (downloader && downloader.exitCode === null) downloader.kill();
    fs.writeFileSync(path.join(dir, 'failure.json'), JSON.stringify({ stage, code, trace }, null, 2));
    console.log('BROWSER_AUTH_FAILURE ' + JSON.stringify({ stage, code }));
    stage = 'failed'; reportState();
  }
});
