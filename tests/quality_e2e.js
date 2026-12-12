// Load the real built main/preload/renderer and use its UI/IPC in an isolated profile.
const electron = require('electron');
const { app, BrowserWindow } = electron;
const fs = require('fs');
const path = require('path');
const Module = require('module');
const cp = require('child_process');
const crypto = require('crypto');
const assert = require('assert/strict');
const dir = process.env.XGET_QUALITY_DIR;
const bundle = process.env.XGET_QUALITY_BUNDLE;
if (!dir || !bundle || !path.basename(dir).startsWith('quality-1.0.2-')) throw new Error('Use run_quality_e2e.js');
const profile = path.join(dir, 'profile');
const downloads = path.join(dir, 'downloads');
fs.mkdirSync(profile); fs.mkdirSync(downloads);
app.setPath('userData', profile);
app.setPath('downloads', downloads);
const data = path.join(profile, 'XGetClone');
fs.mkdirSync(data);
fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ downloadDir: downloads, cacheDir: path.join(profile, 'cache'), useCookies: process.env.XGET_QUALITY_COOKIES === 'chrome', cookieBrowser: 'chrome', privacyMode: false, preferMp4: true, proxy: { enabled: false }, licenseServer: { enabled: false } }));
Object.defineProperty(app, 'isPackaged', { value: true });
Object.defineProperty(process, 'resourcesPath', { value: bundle });
const trace = { selector: null, requestedFormatIds: null, merged: false, events: [] };
const originalLoad = Module._load;
let win, downloader, stage = 'initializing';
class TestWindow extends BrowserWindow {
  constructor(options) {
    super({ ...options, show: false }); win = this;
    const send = this.webContents.send.bind(this.webContents);
    this.webContents.send = (channel, value) => {
      if (channel === 'download:status') trace.events.push({ status: value.status, code: value.code });
      return send(channel, value);
    };
  }
}
Module._load = function (id, parent, isMain) {
  if (parent?.filename === path.join(bundle, 'app.asar', 'main.js')) {
    if (id === 'electron') return { ...electron, BrowserWindow: TestWindow };
  }
  if (parent?.filename === path.join(bundle, 'app.asar', 'src', 'main', 'download.js')) {
    if (id === 'node:child_process') return { ...cp, spawn: (exe, args, options) => {
      trace.selector = args[args.indexOf('-f') + 1];
      const child = cp.spawn(exe, args, options);
      downloader = child;
      let buffer = '';
      child.stdout.on('data', bytes => {
        buffer = (buffer + bytes.toString()).slice(-16000);
        const match = buffer.match(/Downloading \d+ format\(s\):\s*([\w.+-]+)/);
        if (match) trace.requestedFormatIds = match[1];
        if (buffer.includes('[Merger]')) trace.merged = true;
      });
      return child;
    } };
  }
  return originalLoad.call(this, id, parent, isMain);
};
process.on('unhandledRejection', () => { console.log('QUALITY_FAILURE unhandled application rejection'); app.exit(1); });
require(path.join(bundle, 'app.asar', 'main.js'));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const progress = setInterval(() => {
  const bytes = fs.readdirSync(downloads).reduce((sum, name) => sum + fs.statSync(path.join(downloads, name)).size, 0);
  console.log('QUALITY_PROGRESS ' + JSON.stringify({ bytes, merged: trace.merged, status: trace.events.at(-1)?.status }));
}, 20000);
app.whenReady().then(async () => {
  try {
    for (let i = 0; !win && i < 100; i++) await delay(50);
    assert.ok(win, 'Application window not created');
    if (win.webContents.isLoading()) await new Promise(resolve => win.webContents.once('did-finish-load', resolve));
    stage = 'parsing';
    await win.webContents.executeJavaScript("window.xgetAnalyzeUrl('https://www.youtube.com/watch?v=8qwNyRDl-UY')");
    const selection = await win.webContents.executeJavaScript(`({ visible: document.querySelector('#parse-modal').classList.contains('show'), label: document.querySelector('.parse-formats select')?.selectedOptions[0]?.textContent, selector: document.querySelector('.parse-formats select')?.value, error: document.querySelector('#parse-error-code').textContent })`);
    console.log('QUALITY_SELECTION ' + JSON.stringify(selection));
    assert.equal(selection.visible, true, selection.error);
    assert.match(selection.label, /2160p/);
    assert.match(selection.selector, /height=2160/);
    stage = 'downloading';
    await win.webContents.executeJavaScript("document.querySelector('#parse-download').click()");
    const deadline = Date.now() + 12 * 60 * 1000;
    while (!['completed', 'failed'].includes(trace.events.at(-1)?.status) && Date.now() < deadline) await delay(1000);
    assert.equal(trace.events.at(-1)?.status, 'completed', trace.events.at(-1)?.code || 'Download timeout');
    assert.equal(trace.merged, true, 'No actual FFmpeg merge observed');
    assert.ok(trace.requestedFormatIds?.includes('+'), 'Separate video/audio formats not observed');
    const media = fs.readdirSync(downloads).filter(name => /\.(mp4|mkv|webm)$/.test(name));
    assert.equal(media.length, 1);
    const file = path.join(downloads, media[0]);
    const toolRoot = path.join(bundle, 'resources', 'ffmpeg');
    stage = 'probing';
    const metadata = JSON.parse(cp.execFileSync(path.join(toolRoot, 'ffprobe.exe'), ['-v', 'error', '-show_entries', 'format=duration,size:stream=codec_type,codec_name,width,height,avg_frame_rate,sample_rate,channels', '-of', 'json', file], { encoding: 'utf8', windowsHide: true }));
    fs.writeFileSync(path.join(dir, 'probe.json'), JSON.stringify(metadata, null, 2));
    assert.equal(metadata.streams.find(stream => stream.codec_type === 'video')?.height, 2160);
    assert.ok(metadata.streams.some(stream => stream.codec_type === 'audio'));
    assert.ok(Number(metadata.format.duration) > 180);
    console.log('QUALITY_MERGED ' + JSON.stringify({ requestedFormatIds: trace.requestedFormatIds, metadata }));
    stage = 'decoding';
    cp.execFileSync(path.join(toolRoot, 'ffmpeg.exe'), ['-hide_banner', '-v', 'error', '-xerror', '-i', file, '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-'], { timeout: 5 * 60 * 1000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase();
    const cfgFile = path.join(data, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); cfg.useCookies = false;
    fs.writeFileSync(cfgFile, JSON.stringify(cfg));
    const record = { success: true, selection, trace, metadata, file: media[0], sha256, fullDecodePassed: true, ordinaryUserConfigChanged: false, cookiesExported: false };
    fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(record, null, 2));
    console.log('QUALITY_PASS ' + JSON.stringify({ file: media[0], sha256, height: 2160, fullDecodePassed: true }));
    clearInterval(progress);
    app.exit(0);
  } catch (error) {
    const code = error.code || error.name;
    if (downloader && downloader.exitCode === null) {
      downloader.kill();
      await Promise.race([new Promise(resolve => downloader.once('close', resolve)), delay(2000)]);
    }
    fs.writeFileSync(path.join(dir, 'failure.json'), JSON.stringify({ trace, stage, error: code }, null, 2));
    console.log('QUALITY_FAILURE ' + stage + ':' + code);
    clearInterval(progress);
    app.exit(1);
  }
});
