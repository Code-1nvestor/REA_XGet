// No public URLs or browser profiles. On Linux set XGET_TEST_YTDLP to a local
// yt-dlp executable if it is not installed in /usr/bin.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { runDownload } = require('../src/main/download');
const { createContext } = require('../src/main/ytdlp');
const { selectorForHeight } = require('../src/shared/format-selection');

const windows = process.platform === 'win32';
const resources = path.resolve(__dirname, '../resources');
const tools = {
  node: windows ? path.join(resources, 'node.exe') : process.execPath,
  ytDlp: windows ? path.join(resources, 'yt-dlp.exe') : process.env.XGET_TEST_YTDLP || '/usr/bin/yt-dlp',
  ffmpeg: windows ? path.join(resources, 'ffmpeg/ffmpeg.exe') : '/usr/bin/ffmpeg',
  ffprobe: windows ? path.join(resources, 'ffmpeg/ffprobe.exe') : '/usr/bin/ffprobe',
};
const skip = !windows && !process.env.XGET_TEST_YTDLP && !fs.existsSync(tools.ytDlp)
  ? 'Set XGET_TEST_YTDLP to run the real loopback download' : false;

function localContext() {
  // Even a machine with a global proxy must fetch these fixtures on loopback.
  const context = createContext();
  for (const key of ['NO_PROXY', 'no_proxy']) {
    context.env[key] = [context.env[key], '127.0.0.1'].filter(Boolean).join(',');
  }
  return context;
}

async function download(t, resolution, format, interrupt = false) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xget 下载-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const downloadDir = path.join(root, 'output');
  fs.mkdirSync(downloadDir);
  const input = path.join(root, 'source.mp4');
  execFileSync(tools.ffmpeg, [
    '-v', 'error', '-nostdin', '-n', '-f', 'lavfi', '-i', 'testsrc2=size=96x64:duration=1',
    '-f', 'lavfi', '-i', 'sine=duration=1', '-c:v', 'libx264', '-c:a', 'aac', input,
  ], { windowsHide: true, timeout: 15000 });
  const media = fs.readFileSync(input);

  // An HLS master supplies codec metadata for the real automatic selector.
  // The negative case deliberately advertises more pixels than the MP4 has.
  const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=180000,RESOLUTION=' + resolution
    + ',CODECS="avc1.64001f,mp4a.40.2"\nmedia.m3u8\n';
  const playlist = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-MEDIA-SEQUENCE:0\n'
    + '#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nvideo.mp4\n#EXT-X-ENDLIST\n';
  let requests = 0, receivedCookie = false;
  const server = http.createServer((req, res) => {
    if (req.headers.cookie) receivedCookie = true;
    if (req.url === '/video.mp4') {
      requests++;
      if (interrupt && requests === 1) return res.writeHead(503).end();
      return res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': media.length }).end(media);
    }
    if (!['/master.m3u8', '/media.m3u8'].includes(req.url)) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
    res.end(req.url === '/master.m3u8' ? master : playlist);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const url = `http://127.0.0.1:${server.address().port}/master.m3u8`;
  const stages = [], progress = [];
  const result = await runDownload(
    { taskId: randomUUID(), options: { url, format, downloadDir }, attempt: 1 },
    { signal: AbortSignal.timeout(45000), stage: s => stages.push(s), report: p => progress.push(p) },
    { preferMp4: true, useCookies: false, proxy: { enabled: false }, speedLimit: 'unlimited' }, tools,
    { createContext: localContext },
  );
  assert.equal(receivedCookie, false);
  assert.ok(requests >= (interrupt ? 2 : 1), 'The local media must actually be fetched');
  assert.ok(progress.some(p => p > 0), 'yt-dlp output must still include progress');
  assert.ok(stages.includes('checking'), JSON.stringify(result));
  return { result, downloadDir };
}

test('real yt-dlp retries a local 503 and publishes a playable MP4 with both tracks', { skip }, async t => {
  const { result, downloadDir } = await download(t, '96x64', 'best', true);
  assert.equal(result.success, true, result.error);
  assert.equal(path.dirname(result.output), downloadDir);
  const info = JSON.parse(execFileSync(tools.ffprobe, [
    '-v', 'error', '-show_streams', '-show_format', '-of', 'json', result.output,
  ], { encoding: 'utf8', windowsHide: true, timeout: 10000 }));
  assert.equal(info.streams.find(s => s.codec_type === 'video')?.height, 64);
  assert.ok(info.streams.some(s => s.codec_type === 'audio'));
  assert.ok(Number(info.format.duration) > 0);
  execFileSync(tools.ffmpeg, [
    '-v', 'error', '-nostdin', '-xerror', '-i', result.output, '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-',
  ], { windowsHide: true, timeout: 10000 });
});

test('real FFprobe rejects a 64p download advertised as 720p before publication', { skip }, async t => {
  const { result, downloadDir } = await download(t, '1280x720', selectorForHeight(720));
  assert.equal(result.success, false);
  assert.equal(result.code, 'HEIGHT_MISMATCH');
  assert.equal(fs.readdirSync(downloadDir).some(name => name.endsWith('.mp4')), false);
});
