'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');

const { createDownloadRunner, prepareRequest } = require('../src/main/download-job');
const { createOutputStage, STAGE_PREFIX } = require('../src/main/safe-output');
const { probeFile } = require('../src/main/converter');
const formats = require('../src/shared/format-selection');
const ytdlp = require('../src/main/ytdlp');

const resources = path.resolve(__dirname, '../resources');
const tools = {
  ytDlp: path.join(resources, 'yt-dlp.exe'),
  node: path.join(resources, 'node.exe'),
  ffmpeg: path.join(resources, 'ffmpeg', 'ffmpeg.exe'),
  ffprobe: path.join(resources, 'ffmpeg', 'ffprobe.exe'),
};
const TEMP_PREFIX = 'xget-file-safety-media-';

function temporaryDirectory(t) {
  const base = fs.realpathSync(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(base, TEMP_PREFIX));
  const realDirectory = fs.realpathSync(directory);
  assert.equal(path.dirname(realDirectory), base);
  assert.ok(path.basename(realDirectory).startsWith(TEMP_PREFIX));
  t.after(() => {
    const current = fs.realpathSync(directory);
    assert.equal(current, realDirectory);
    assert.equal(path.dirname(current), base);
    assert.ok(path.basename(current).startsWith(TEMP_PREFIX));
    fs.rmSync(current, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  });
  return realDirectory;
}

function requireTools() {
  for (const file of Object.values(tools)) {
    assert.ok(fs.existsSync(file), `Bundled tool required: ${path.basename(file)}`);
  }
}

function createFixtures(directory) {
  const video = path.join(directory, 'video-2160p.mp4');
  const audio = path.join(directory, 'audio.m4a');
  const subtitle = path.join(directory, 'captions.en.srt');
  execFileSync(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=c=blue:s=3840x2160:r=2',
    '-t', '1', '-an', '-c:v', 'mpeg4', '-q:v', '28', '-pix_fmt', 'yuv420p', video,
  ], { windowsHide: true, timeout: 60000 });
  execFileSync(tools.ffmpeg, [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'sine=frequency=700:sample_rate=44100',
    '-t', '1', '-vn', '-c:a', 'aac', '-b:a', '96k', audio,
  ], { windowsHide: true, timeout: 30000 });
  fs.writeFileSync(subtitle, [
    '1',
    '00:00:00,000 --> 00:00:00,900',
    'offline subtitle safety fixture',
    '',
  ].join('\r\n'), 'utf8');
  const metadata = {
    id: 'media-safety',
    title: 'Media Safety Fixture',
    extractor: 'generic',
    extractor_key: 'Generic',
    webpage_url: 'https://example.invalid/media-safety',
    duration: 1,
    formats: [
      {
        format_id: 'video4k', url: pathToFileURL(video).href,
        ext: 'mp4', width: 3840, height: 2160,
        vcodec: 'mpeg4', acodec: 'none', filesize: fs.statSync(video).size,
      },
      {
        format_id: 'audio', url: pathToFileURL(audio).href,
        ext: 'm4a', width: null, height: null,
        vcodec: 'none', acodec: 'aac', abr: 96,
        filesize: fs.statSync(audio).size,
      },
    ],
    subtitles: {
      en: [{ url: pathToFileURL(subtitle).href, ext: 'srt' }],
    },
  };
  const metadataPath = path.join(directory, 'metadata.json');
  fs.writeFileSync(metadataPath, JSON.stringify(metadata), 'utf8');
  return { video, audio, subtitle, metadataPath };
}

function createRunner({ fixturePath, requestUrl, config, diagnostics }) {
  return createDownloadRunner({
    ytdlp: {
      ...ytdlp,
      commonArgs: (...args) => [
        ...ytdlp.commonArgs(...args),
        '--proxy', 'http://127.0.0.1:9', '--socket-timeout', '2', '--retries', '0',
      ],
    },
    tools,
    spawn(file, args, options) {
      assert.equal(file, tools.ytDlp);
      assert.equal(args.at(-2), '--');
      assert.equal(args.at(-1), requestUrl);
      // The production URL validator intentionally accepts HTTP(S) only.
      // This test-only injection makes yt-dlp read local fixture media without
      // granting file URL support to the application itself.
      const commandArgs = args.slice(0, -2);
      commandArgs.push('--enable-file-urls', '--no-check-formats', '--load-info-json', fixturePath);
      const child = spawn(file, commandArgs, options);
      child.stderr.on('data', data => diagnostics.push(data.toString()));
      return child;
    },
    createOutputStage,
    probe: (file, signal) => probeFile(tools.ffprobe, file, { signal }),
    license: { canDownload: () => ({ allowed: true }), getLevel: () => 'pro', LEVELS: { FREE: 'free' } },
    getConfig: () => config,
    getCookies: () => { throw new Error('Offline fixture must not request browser data'); },
    onResult() {},
    onStart() {},
    onCleanupError: () => assert.fail('Temporary download stage could not be cleaned up'),
  });
}

function control(taskId) {
  const stages = [];
  return {
    taskId,
    signal: AbortSignal.timeout(60000),
    status: stage => stages.push(stage),
    progress() {},
    stages,
  };
}

test('concurrent 4K download and subtitle publication preserves existing output', { timeout: 180000 }, async t => {
  requireTools();
  const directory = temporaryDirectory(t);
  const fixture = createFixtures(directory);
  const downloadDir = path.join(directory, 'downloads');
  fs.mkdirSync(downloadDir, { recursive: true });
  const requestUrl = 'https://example.invalid/media-safety';
  const config = { downloadDir, preferMp4: true, useCookies: false, speedLimit: 'unlimited' };
  const prepared = prepareRequest({
    url: requestUrl,
    format: formats.selectorForHeight(2160),
    subtitleMode: 'subtitle',
    subtitleLang: 'en',
  }, config, tools, ytdlp);
  assert.equal(prepared.success, true, JSON.stringify(prepared));
  const diagnostics = [];
  const runner = createRunner({ fixturePath: fixture.metadataPath, requestUrl, config, diagnostics });

  const expectedBase = 'Media Safety Fixture [media-safety] [2160p]';
  const sentinel = Buffer.from('existing finished media must remain unchanged', 'utf8');
  const existingMedia = ['mp4', 'mkv', 'en.srt'].map(extension => {
    const file = path.join(downloadDir, `${expectedBase}.${extension}`);
    fs.writeFileSync(file, sentinel);
    return file;
  });

  const firstControl = control('media-safety-1');
  const secondControl = control('media-safety-2');
  const [first, second] = await Promise.all([
    runner(prepared.request, firstControl),
    runner(prepared.request, secondControl),
  ]);
  for (const result of [first, second]) {
    assert.equal(result.success, true, `${JSON.stringify(result)}\n${diagnostics.join('')}`);
    assert.equal(result.artifacts.length, 2);
    const video = result.artifacts.find(artifact => artifact.kind === 'video');
    const subtitle = result.artifacts.find(artifact => artifact.kind === 'subtitle');
    assert.ok(video && subtitle);
    assert.equal(subtitle.path, path.join(downloadDir, path.parse(video.path).name + '.en.srt'));
  }
  for (const file of existingMedia) assert.deepEqual(fs.readFileSync(file), sentinel);

  const mediaArtifacts = [first, second].map(result => result.artifacts.find(artifact => artifact.kind === 'video'));
  const subtitleArtifacts = [first, second].map(result => result.artifacts.find(artifact => artifact.kind === 'subtitle'));
  assert.equal(new Set(mediaArtifacts.map(artifact => artifact.path)).size, 2, 'Concurrent jobs must get distinct media paths');
  assert.equal(new Set(subtitleArtifacts.map(artifact => artifact.path)).size, 2, 'Concurrent jobs must get distinct subtitle paths');
  for (const artifact of mediaArtifacts) {
    assert.equal(path.dirname(artifact.path), fs.realpathSync.native(downloadDir));
    assert.match(path.basename(artifact.path), new RegExp(`^${expectedBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\([12]\\)\\.(?:mp4|mkv)$`));
    const info = await probeFile(tools.ffprobe, artifact.path);
    assert.equal(info.success, true, info.error);
    assert.equal(info.width, 3840);
    assert.equal(info.height, 2160);
    assert.equal(info.hasVideo, true);
    assert.equal(info.hasAudio, true);
    execFileSync(tools.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-xerror', '-i', artifact.path, '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-'], {
      windowsHide: true, timeout: 30000, stdio: ['ignore', 'ignore', 'pipe'],
    });
  }
  for (const artifact of subtitleArtifacts) {
    assert.match(path.basename(artifact.path), new RegExp(`^${expectedBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\([12]\\)\\.en\\.srt$`));
    assert.match(fs.readFileSync(artifact.path, 'utf8'), /offline subtitle safety fixture/);
  }
  assert.ok(firstControl.stages.includes('checking') && secondControl.stages.includes('checking'));
  assert.ok(fs.readdirSync(downloadDir).every(name => !name.startsWith(STAGE_PREFIX)));
});
