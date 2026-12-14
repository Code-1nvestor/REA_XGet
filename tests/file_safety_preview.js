'use strict';

// Run via file_safety_preview.cmd, or pass --check to Electron for an unattended smoke test.
// The picker returns samples, the browser bridge is disabled, and --check accepts the confirmation.
// Conversion, rename, IPC and the renderer use the checkout.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const Module = require('node:module');
const { execFileSync } = require('node:child_process');
const { mountSamples, readFrames } = require('./file_safety_panel');
const electron = require('electron');
const { app, BrowserWindow, ipcMain, session } = electron;
const check = process.argv.includes('--check');
const root = path.resolve(__dirname, '..');
const entry = path.join(root, 'main.js');
const base = path.join(root, '.tmp_test');
fs.mkdirSync(base, { recursive: true });
assert.equal(fs.realpathSync.native(base), base);
const folder = fs.mkdtempSync(path.join(base, 'file-safety-preview-'));
const media = path.join(folder, '转换');
const rename = path.join(folder, '改名');
const profile = path.join(folder, 'profile');
for (const dir of [media, rename, profile]) fs.mkdirSync(dir);
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.setPath('downloads', folder);
console.log('PREVIEW ' + folder);

const input = path.join(media, '样片.mp4');
const previous = path.join(media, '样片 (1).mp4');
// A separate subtitle name prevents players from automatically loading it on the source.
const subtitle = path.join(media, '验收字幕.srt');
const samples = [[input, '0x1676FF'], [previous, '0xFFD000']];
for (const [file, color] of samples) {
  execFileSync(path.join(root, 'resources/ffmpeg/ffmpeg.exe'), [
    '-nostdin', '-n', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25',
    '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '5',
    '-vf', `drawbox=w=iw:h=44:color=${color}:t=fill,drawbox=y=ih-72:w=iw:h=72:color=black:t=fill`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-movflags', '+faststart', file,
  ], { windowsHide: true, timeout: 15000 });
}
fs.writeFileSync(subtitle, '1\n00:00:00,000 --> 00:00:05,000\nXGet file safety\n', { flag: 'wx' });
const names = ['01_A.txt', '02_a.txt', '03_B.txt'];
for (const name of names) fs.writeFileSync(path.join(rename, name), name, { flag: 'wx' });

const picks = new Map([
  ['选择视频文件', input], ['选择视频目录', media],
  ['选择字幕文件', subtitle], ['选择要操作的目录', rename],
]);
const dialog = {
  async showOpenDialog(_window, { title }) {
    const file = picks.get(title);
    return file ? { canceled: false, filePaths: [file] } : { canceled: true, filePaths: [] };
  },
};
const allowed = new Set([
  'config:get', 'tools:check', 'license:get', 'download:list', 'browser:getMedia', 'floatball:getState',
  'rename:chooseDir', 'rename:preview', 'rename:apply', 'converter:addFiles', 'converter:addFolder',
  'converter:chooseSubtitle', 'converter:start', 'converter:probe', 'converter:cancelAll', 'converter:openOutput',
]);
const previewIPC = {
  handle(channel, handler) {
    if (!allowed.has(channel)) return;
    ipcMain.handle(channel, (event, ...args) => {
      if (channel === 'rename:apply' || channel === 'rename:preview') assert.equal(args[0], rename);
      if (channel === 'converter:start') {
        const job = args[0];
        assert.equal(path.dirname(job.input), media);
        assert.ok(!job.outputDir && (!job.subtitle || job.subtitle === subtitle));
      }
      if (channel === 'converter:openOutput') assert.equal(args[0], media);
      return handler(event, ...args);
    });
  },
};

class PreviewWindow extends BrowserWindow {
  constructor(options) {
    super({ ...options, show: false });
    if (check) this.webContents.setBackgroundThrottling(false);
    this.webContents.openDevTools = () => {};
    this.webContents.once('did-finish-load', () => ready(this).catch(error => {
      console.error(error);
      app.exit(1);
    }));
  }
}

app.whenReady().then(() => {
  for (const s of [session.defaultSession, session.fromPartition('persist:xget-browser')]) {
    s.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_, done) => done({ cancel: true }));
  }
});
const load = Module._load;
Module._load = function (name, parent, ...rest) {
  if (parent?.filename === entry && name === 'electron') {
    return { ...electron, BrowserWindow: PreviewWindow, ipcMain: previewIPC, dialog };
  }
  if (parent?.filename === entry && name === './src/main/browser-bridge') {
    return { BrowserBridge: class { async start() {} close() {} } };
  }
  return load.call(this, name, parent, ...rest);
};
try { require(entry); } finally { Module._load = load; }

async function ready(win) {
  const run = code => win.webContents.executeJavaScript(code);
  const click = selector => run('document.querySelector(' + JSON.stringify(selector) + ').click()');
  async function snapshot(name) {
    // A hidden window can still have the previous step's frame in the compositor.
    await run(`new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('等待预览窗口绘制超时')), 5000);
      requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timeout); resolve(null); }));
    })`);
    const image = await win.webContents.capturePage();
    fs.writeFileSync(path.join(folder, name + '.png'), image.toPNG(), { flag: 'wx' });
  }
  async function waitFor(expression) {
    for (let i = 0; i < 250; i++) {
      if (await run(expression)) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('未达到预期界面状态，' + expression);
  }
  await win.webContents.insertCSS('#topbar-right, [data-page="downloader"], [data-page="browser"], .conv-output, #conv-add-folder, #conv-empty { display:none !important }');
  await run("document.querySelectorAll('.tk-card').forEach(card => { card.hidden = card.querySelector('.tk-title').textContent !== '批量修改文件名'; if (card.hidden) card.style.display = 'none'; })");
  await run("document.querySelector('.logo').textContent = '文件安全验收 · 仅用样片'");
  await click('[data-page="converter"]');
  const urls = samples.map(([file]) => pathToFileURL(file).href);
  await run(`(${mountSamples})(${JSON.stringify(urls)})`);
  if (!check) {
    win.setTitle('REA_XGet 文件安全验收 · ' + folder);
    win.show();
    return;
  }
  const originals = [input, previous, subtitle].map(file => [file, fs.readFileSync(file)]);
  const playing = "[...document.querySelectorAll('#samples video')].every(v => v.videoWidth === 640 && v.videoHeight === 360 && v.muted && !v.paused && v.currentTime > 0.1)";
  await waitFor("document.querySelectorAll('#samples video').length === 2 && " + playing);
  await snapshot('before');
  await click('#conv-add-files');
  await waitFor("!!document.querySelector('.conv-item')");
  await click('#conv-start-all');
  await waitFor("!!document.querySelector('.conv-status.completed')");
  assert.match(await run("document.querySelector('.conv-meta').textContent"), /已保存为 样片 \(2\)\.mp4/);
  await checkPlayback('样片 (2).mp4', false);
  const firstOutput = path.join(media, '样片 (2).mp4');
  originals.push([firstOutput, fs.readFileSync(firstOutput)]);
  await click('[data-act="remove"]');
  await click('#conv-add-files');
  await waitFor("!!document.querySelector('.conv-item')");
  await click('[data-act="subtitle"]');
  await waitFor("document.querySelector('.conv-meta').textContent.includes('验收字幕.srt')");
  await run("document.querySelector('#conv-sub-mode').value='burn'");
  await click('#conv-start-all');
  await waitFor("!!document.querySelector('.conv-status.completed')");
  await checkPlayback('样片 (3).mp4', true);

  const videos = fs.readdirSync(media).filter(name => name.endsWith('.mp4'));
  assert.deepEqual(videos.sort(), ['样片.mp4', '样片 (1).mp4', '样片 (2).mp4', '样片 (3).mp4'].sort());
  for (const name of videos) {
    const { streams } = JSON.parse(execFileSync(path.join(root, 'resources/ffmpeg/ffprobe.exe'), [
      '-v', 'error', '-show_entries', 'stream=codec_name,codec_tag_string,pix_fmt', '-of', 'json', path.join(media, name),
    ], { encoding: 'utf8', windowsHide: true, timeout: 10000 }));
    assert.ok(streams.some(s => s.codec_tag_string === 'avc1' && s.codec_name === 'h264' && s.pix_fmt === 'yuv420p'), name);
    assert.ok(streams.some(s => s.codec_name === 'aac'), name);
  }

  async function checkPlayback(name, hasSubtitle) {
    const url = pathToFileURL(path.join(media, name)).href;
    await waitFor(`document.querySelector('#samples video[data-output]')?.src === ${JSON.stringify(url)}`);
    await waitFor(playing);
    const first = await run(`(${readFrames})()`);
    await new Promise(resolve => setTimeout(resolve, 400));
    const second = await run(`(${readFrames})()`);
    assert.deepEqual(second.map(frame => frame.band), ['blue', 'yellow', 'blue']);
    assert.deepEqual(second.map(frame => frame.subtitles), [false, false, hasSubtitle]);
    for (const [i, frame] of second.entries()) {
      assert.notEqual(frame.motion, first[i].motion, '画面没有变化，位置 ' + (i + 1));
    }
    for (const [file, bytes] of originals) assert.ok(fs.readFileSync(file).equals(bytes), file + ' 被更改');
    await snapshot(hasSubtitle ? 'subtitles' : 'converted');
    console.log('PASS PREVIEW_PLAYBACK', name, 'blue/yellow/blue', { hasSubtitle });
  }
  await click('[data-page="toolkit"]');
  await click('.tk-card:not([hidden])');
  await click('#rn-choose');
  await waitFor("!!document.querySelector('#rn-dir').value");
  await run("document.querySelector('#rn-type').value='index_remove'");
  await click('#rn-preview');
  await waitFor("document.querySelector('#rn-count').textContent.includes('整批无法执行')");
  assert.equal(await run("document.querySelector('#rn-apply').disabled"), true);
  assert.deepEqual(fs.readdirSync(rename).sort(), names);
  await run("document.querySelector('#rn-type').value='index_add'; window.confirm = () => true; void 0");
  await click('#rn-preview');
  await waitFor("!document.querySelector('#rn-apply').disabled");
  await click('#rn-apply');
  await waitFor("document.querySelector('#rn-count').textContent.includes('已重命名 3 个文件')");
  for (const name of names) assert.equal(fs.readFileSync(path.join(rename, name.slice(0, 3) + name), 'utf8'), name);
  console.log('PASS FILE_SAFETY_UI');
  app.quit();
}
