'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { createDownloadRunner, prepareRequest } = require('../src/main/download-job');
const { createOutputStage, STAGE_PREFIX } = require('../src/main/safe-output');
const { convertFile, probeFile } = require('../src/main/converter');
const { previewPlaylist } = require('../src/main/playlist-preview');
const ytdlp = require('../src/main/ytdlp');

const resources = path.resolve(__dirname, '../resources');
const tools = {
  ytDlp: path.join(resources, 'yt-dlp.exe'),
  node: path.join(resources, 'node.exe'),
  ffmpeg: path.join(resources, 'ffmpeg', 'ffmpeg.exe'),
  ffprobe: path.join(resources, 'ffmpeg', 'ffprobe.exe'),
};
const TEMP_PREFIX = 'xget-download-engine-';

function temporaryDirectory(t) {
  const base = fs.realpathSync(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(base, TEMP_PREFIX));
  t.after(() => {
    const resolved = fs.realpathSync(directory);
    assert.equal(resolved, directory);
    assert.equal(path.dirname(resolved), base);
    assert.ok(path.basename(resolved).startsWith(TEMP_PREFIX));
    fs.rmSync(resolved, { recursive: true, maxRetries: 4, retryDelay: 100 });
  });
  return directory;
}

async function serveFixture(t, bytes) {
  const server = http.createServer((request, response) => {
    if (request.url !== '/video.mp4' || !['GET', 'HEAD'].includes(request.method)) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': bytes.length });
    response.end(request.method === 'GET' ? bytes : undefined);
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
  } catch (error) {
    if (!['EPERM', 'EACCES'].includes(error.code)) throw error;
    t.diagnostic('Loopback bind denied. Using a local-file fixture with the bundled downloader and FFprobe.');
    return null;
  }
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/video.mp4`;
}

test('synthetic download publishes real playable media, locates the final file and never replaces a same-name file', { timeout: 60000 }, async t => {
  for (const file of Object.values(tools)) assert.ok(fs.existsSync(file), `Bundled tool required: ${path.basename(file)}`);
  const directory = temporaryDirectory(t);
  const source = path.join(directory, 'source.mp4');
  execFileSync(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=12',
    '-f', 'lavfi', '-i', 'sine=frequency=700:sample_rate=44100', '-t', '1',
    '-c:v', 'mpeg4', '-c:a', 'aac', source,
  ], { windowsHide: true, timeout: 15000 });
  const bytes = fs.readFileSync(source);
  const url = await serveFixture(t, bytes);
  const requestUrl = url || 'http://127.0.0.1:9/video.mp4';
  let useLoopback = Boolean(url);
  function writeFixture(name, mediaUrl) {
    const fixture = path.join(directory, name);
    fs.writeFileSync(fixture, JSON.stringify({
      id: 'offline-download', title: 'Offline download fixture', extractor: 'generic', extractor_key: 'Generic',
      webpage_url: requestUrl, duration: 1,
      formats: [{ format_id: 'combined', url: mediaUrl, ext: 'mp4', width: 160, height: 90, vcodec: 'mpeg4', acodec: 'aac' }],
    }));
    return fixture;
  }
  const localFixture = writeFixture('local media.json', pathToFileURL(source).href);
  const loopbackFixture = url ? writeFixture('loopback media.json', url) : null;
  const config = { downloadDir: path.join(directory, 'Media % test'), preferMp4: true, useCookies: false, speedLimit: '8K' };
  const diagnostics = [];
  const runner = createDownloadRunner({
    ytdlp: {
      ...ytdlp,
      commonArgs: (...args) => [...ytdlp.commonArgs(...args), '--proxy', '', '--socket-timeout', '3', '--retries', '0'],
    },
    tools,
    spawn(file, args, options) {
      assert.equal(args.at(-1), requestUrl);
      const commandArgs = args.slice(0, -2);
      // Synthetic metadata supplies codec/size information usually provided by a site extractor.
      // Only the fixture runner can enable a file URL. Production accepts HTTP(S) only.
      if (!useLoopback) commandArgs.push('--enable-file-urls');
      commandArgs.push('--load-info-json', useLoopback ? loopbackFixture : localFixture);
      const child = spawn(file, commandArgs, options);
      child.stderr.on('data', data => diagnostics.push(data.toString()));
      return child;
    },
    createOutputStage,
    probe: (file, signal) => probeFile(tools.ffprobe, file, { signal }),
    license: { canDownload: () => ({ allowed: true }), getLevel: () => 'pro', LEVELS: { FREE: 'free' } },
    getConfig: () => config,
    getCookies: () => { throw new Error('Anonymous fixtures should not request browser data'); },
    onResult() {},
    onStart() {},
    onCleanupError: () => assert.fail('Temporary files could not be cleaned up'),
  });
  const prepared = prepareRequest({ url: requestUrl, format: 'best' }, config, tools, ytdlp);
  assert.equal(prepared.success, true);
  async function download(taskId) {
    const stages = [];
    const samples = [];
    const run = () => runner(prepared.request, {
      signal: AbortSignal.timeout(20000), progress: (percent, speed) => samples.push({ percent, speed }),
      status: stage => stages.push(stage), taskId,
    });
    let result = await run();
    if (useLoopback && !result.success && result.code === 'NETWORK' && /WinError 10013|\[Errno 13\]/.test(diagnostics.join(''))) {
      useLoopback = false;
      diagnostics.length = 0;
      stages.length = 0;
      samples.length = 0;
      t.diagnostic('Loopback connect denied. Using a local-file fixture with the bundled downloader and FFprobe.');
      result = await run();
    }
    assert.equal(result.success, true, `${JSON.stringify(result)}\n${diagnostics.join('')}`);
    assert.ok(stages.includes('downloading') && stages.includes('checking'));
    assert.ok(samples.some(({ speed }) => Number.isFinite(speed) && speed > 0), 'Bundled downloader should report a measured transfer rate');
    assert.deepEqual(samples.at(-1), { percent: 100, speed: null });
    assert.equal(result.artifacts.length, 1);
    const [artifact] = result.artifacts;
    assert.equal(artifact.kind, 'video');
    assert.equal(artifact.format, 'MP4');
    assert.equal(artifact.height, 90);
    assert.equal(path.dirname(artifact.path), fs.realpathSync.native(config.downloadDir));
    assert.deepEqual(fs.readFileSync(artifact.path), bytes);
    return artifact.path;
  }

  const first = await download('first');
  const original = Buffer.from('Existing fixture file must remain intact');
  fs.writeFileSync(first, original);
  const second = await download('collision');
  assert.notEqual(first, second);
  assert.deepEqual(fs.readFileSync(first), original);
  assert.ok(fs.readdirSync(config.downloadDir).every(name => !name.startsWith(STAGE_PREFIX)));

  const converted = await convertFile(tools.ffmpeg, tools.ffprobe, { input: source, format: 'mp4' });
  assert.equal(converted.success, true, converted.error);
  assert.equal(path.basename(converted.output), 'source (1).mp4');
  assert.deepEqual(fs.readFileSync(source), bytes);
  assert.equal((await probeFile(tools.ffprobe, converted.output)).height, 90);
  assert.ok(fs.readdirSync(directory).every(name => !name.startsWith(STAGE_PREFIX)));
});

test('playlist preview keeps individual projected URLs and positions and reports omitted and truncated entries', async () => {
  const playlistUrl = 'https://www.youtube.com/playlist?list=mocked-playlist';
  const rows = [
    { index: 1, title: 'First "quoted"', id: 'fixtureId01', extractor: 'Youtube' },
    { index: 3, title: 'Third', page: 'https://example.test/individual' },
    { index: 4, title: 'Invalid address', url: 'https://fakeuser:fakepassword@example.test/video' },
    { index: 5, title: 'Nested playlist', page: playlistUrl },
    { index: 201, title: 'Beyond limit', url: 'https://example.test/later' },
    { index: null, title: 'Single direct video', url: 'https://example.test/single' },
  ];
  let cleaned = 0;
  const result = await previewPlaylist(playlistUrl, { useCookies: false }, tools, {
    exists: () => true,
    createContext: () => ({ env: {}, cleanup: () => cleaned++ }),
    execFile(_file, args, _options, callback) {
      assert.ok(args.includes('--flat-playlist'));
      assert.ok(args.includes('--yes-playlist'));
      assert.ok(args.includes('--skip-download'));
      assert.equal(args.at(-1), playlistUrl);
      callback(null, rows.map(row => JSON.stringify(row)).join('\n'), '');
    },
  });
  assert.deepEqual(result, {
    success: true,
    items: [
      { url: 'https://www.youtube.com/watch?v=fixtureId01', title: 'First "quoted"', playlistPosition: 1 },
      { url: 'https://example.test/individual', title: 'Third', playlistPosition: 3 },
    ],
    omitted: 2,
    truncated: true,
    nextOffset: 200,
  });
  const next = await previewPlaylist(playlistUrl, { useCookies: false }, tools, {
    offset: result.nextOffset,
    exists: () => true,
    createContext: () => ({ env: {}, cleanup: () => cleaned++ }),
    execFile(_file, args, _options, callback) {
      assert.equal(args[args.indexOf('--playlist-items') + 1], '201:401');
      callback(null, JSON.stringify(rows[4]), '');
    },
  });
  assert.equal(next.success, true);
  assert.equal(next.items[0].playlistPosition, 201);
  assert.equal(next.nextOffset, undefined);
  assert.equal(cleaned, 2);
});

test('requesting playlist preview for a single video does not turn it into a playlist', async () => {
  const url = 'https://example.test/only-one';
  const result = await previewPlaylist(url, { useCookies: false }, tools, {
    exists: () => true,
    createContext: () => ({ env: {}, cleanup() {} }),
    execFile(_file, _args, _options, callback) {
      callback(null, JSON.stringify({ index: null, title: 'Single direct video', page: url }), '');
    },
  });
  assert.equal(result.success, false);
  assert.equal(result.code, 'PLAYLIST_UNAVAILABLE');
});
