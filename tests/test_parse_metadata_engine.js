// Offline projection semantics against the bundled yt-dlp, with synthetic data
// only. Every potential network request is directed to a closed loopback port.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const ytdlp = require('../src/main/ytdlp');

const tool = path.resolve(__dirname, '../resources/yt-dlp.exe');
const prefix = 'xget-parse-metadata-';

function fixtureRun(info, verify) {
  assert.ok(fs.existsSync(tool), 'Bundled yt-dlp is required for this offline test');
  const base = fs.realpathSync(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(base, prefix));
  const originalPath = fs.realpathSync(directory);
  try {
    const file = path.join(directory, 'synthetic metadata.json');
    fs.writeFileSync(file, JSON.stringify(info));
    const args = [
      '--ignore-config', '--no-cache-dir', '--no-remote-components', '--no-js-runtimes',
      '--skip-download', '--simulate', '--no-check-formats', '--no-warnings',
      '--encoding', 'utf-8', '--ffmpeg-location', path.resolve(__dirname, '../resources/ffmpeg'),
      '--proxy', 'http://127.0.0.1:9', '--socket-timeout', '1', '--retries', '0',
      '--load-info-json', file,
    ];
    const execute = (extra, maxBuffer = 10 * 1024 * 1024) => execFileSync(tool, [...args, ...extra], {
      windowsHide: true, encoding: 'utf8', timeout: 30000, maxBuffer,
      env: { ...process.env, TEMP: directory, TMP: directory }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    verify(execute, fs.statSync(file).size);
  } finally {
    const current = fs.realpathSync(directory);
    assert.equal(current, originalPath);
    assert.equal(path.dirname(current), base);
    assert.ok(path.basename(current).startsWith(prefix));
    fs.rmSync(current, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}

function video(formatId, height, extra = {}) {
  return { format_id: formatId, url: `https://example.invalid/SYNTHETIC_SECRET/${formatId}.mp4`, ext: 'mp4', width: height * 16 / 9, height, vcodec: 'av01', acodec: 'mp4a.40.2', ...extra };
}

function projected(execute, extra = []) {
  const output = execute([...extra, '--print', ytdlp.PARSE_OUTPUT_TEMPLATE]);
  assert.equal(output.trim().split(/\r?\n/).length, 1, 'Projection must remain one JSON line');
  assert.doesNotMatch(output, /SYNTHETIC_SECRET|http_headers|subtitles|fragments/);
  return { output, info: JSON.parse(output) };
}

test('large subtitle/fragment metadata becomes bounded selection JSON without losing quality fields', () => {
  const title = '离线 "引号" \\ slash\nnewline\ttab %()j 😀';
  const fragments = Array.from({ length: 11000 }, (_, i) => ({ url: `https://example.invalid/SYNTHETIC_SECRET/${i}/` + 'x'.repeat(1024), duration: 1 }));
  fixtureRun({
    id: 'offline-large', title, extractor: 'generic', extractor_key: 'Generic',
    formats: [video('4k', 2160, { tbr: 24000, vbr: 23900, filesize: 120000000, format_note: '2160p "HDR"', has_drm: false, fragments })],
    subtitles: { en: [{ ext: 'vtt', url: 'https://example.invalid/SYNTHETIC_SECRET/' + 'y'.repeat(2 * 1024 * 1024) }] },
    http_headers: { Cookie: 'SYNTHETIC_SECRET' },
  }, (execute, inputBytes) => {
    assert.ok(inputBytes > 10 * 1024 * 1024, 'Synthetic source exceeds the former full-output limit');
    const result = projected(execute);
    assert.ok(Buffer.byteLength(result.output) < 4096, 'Large unused tables do not cross the process boundary');
    assert.equal(result.info.title, title);
    for (const key of ['duration', 'uploader', 'thumbnail']) assert.equal(result.info[key], null);
    assert.deepEqual(result.info.formats[0], {
      format_id: '4k', height: 2160, width: 3840, ext: 'mp4', vbr: 23900, tbr: 24000,
      acodec: 'mp4a.40.2', vcodec: 'av01', format_note: '2160p "HDR"', filesize: 120000000, has_drm: false,
    });
    const clean = ytdlp.publicInfo(result.info);
    assert.equal(clean.title, title);
    assert.equal(clean.formats[0].height, 2160);
    assert.equal('thumbnail' in clean, false);
  });
});

test('format projection preserves DRM markers for the publicInfo filter and handles missing optional fields', () => {
  fixtureRun({
    id: 'offline-drm', title: 'Synthetic DRM selection',
    formats: [video('clear', 1080), video('drm', 2160, { has_drm: true })],
  }, execute => {
    // Keep the synthetic DRM entry solely to prove our projection retains the
    // marker and the existing publicInfo filter excludes it from UI choices.
    const { info } = projected(execute, ['--allow-unplayable-formats']);
    assert.equal(info.formats.find(format => format.format_id === 'drm').has_drm, true);
    const clear = info.formats.find(format => format.format_id === 'clear');
    assert.equal(clear.filesize, undefined);
    assert.equal(clear.format_note, undefined);
    assert.deepEqual(ytdlp.publicInfo(info).formats.map(format => format.format_id), ['clear']);
  });
});

test('missing format lists project to an empty array with valid JSON defaults', () => {
  fixtureRun({ id: 'offline-empty', title: 'Synthetic unavailable formats', extractor: 'generic', extractor_key: 'Generic', formats: [] }, execute => {
    assert.throws(() => execute(['--print', ytdlp.PARSE_OUTPUT_TEMPLATE]), error => {
      const result = ytdlp.classifyError(error, error.stderr);
      assert.equal(result.code, 'NO_MEDIA_FORMATS');
      assert.equal(result.reason, 'FORMAT_UNAVAILABLE');
      return true;
    });
    const { info } = projected(execute, ['--ignore-no-formats-error']);
    assert.deepEqual(info.formats, []);
    assert.equal(info.uploader, null);
    assert.deepEqual(ytdlp.publicInfo(info).formats, []);
  });
});
