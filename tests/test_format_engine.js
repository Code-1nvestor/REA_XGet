// Offline selector semantics against the bundled yt-dlp engine. The synthetic
// metadata and format URLs never point to a real website or user account.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const selection = require('../src/shared/format-selection');

const tool = process.platform === 'win32' ? path.join(__dirname, '../resources/yt-dlp.exe')
  : process.env.XGET_TEST_YTDLP || '/usr/bin/yt-dlp';
const ffmpegDirectory = process.platform === 'win32' ? path.join(__dirname, '../resources/ffmpeg') : '/usr/bin';
const tempPrefix = 'xget-format-engine-';

function video(id, height, ext = 'webm', withAudio = false) {
  return {
    format_id: id, url: `https://example.invalid/${id}.${ext}`,
    ext, protocol: 'https', width: Math.round(height * 16 / 9), height,
    vcodec: ext === 'mp4' ? 'avc1.640028' : 'vp9',
    acodec: withAudio ? 'mp4a.40.2' : 'none',
    tbr: height * 5,
  };
}

function audio() {
  return {
    format_id: 'audio', url: 'https://example.invalid/audio.m4a',
    ext: 'm4a', protocol: 'https', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128,
  };
}

function select(formats, selector, preferMp4 = false) {
  assert.ok(fs.existsSync(tool), 'The bundled resources/yt-dlp.exe is required for this offline test.');
  const tempBase = fs.realpathSync(os.tmpdir());
  const tempDirectory = fs.mkdtempSync(path.join(tempBase, tempPrefix));
  const tempReal = fs.realpathSync(tempDirectory);
  try {
    const fixturePath = path.join(tempDirectory, 'synthetic metadata.json');
    fs.writeFileSync(fixturePath, JSON.stringify({
      id: 'offline-format-test', title: 'Offline format test',
      extractor: 'generic', extractor_key: 'Generic',
      webpage_url: 'https://example.invalid/offline-format-test',
      duration: 2, formats,
    }));
    const args = [
      '--ignore-config', '--no-plugin-dirs', '--no-cache-dir', '--no-remote-components',
      '--no-check-formats', '--simulate', '--dump-json',
      '--encoding', 'utf-8', '--no-js-runtimes',
      '--ffmpeg-location', ffmpegDirectory,
      // Even if a regression tries to fetch a synthetic URL, traffic cannot
      // reach the Internet: every request would target this local closed port.
      '--proxy', 'http://127.0.0.1:9', '--socket-timeout', '1', '--retries', '0',
      '--format', selector,
    ];
    if (preferMp4) args.push('--format-sort', 'res,ext:mp4:m4a');
    args.push('--load-info-json', fixturePath);
    try {
      const stdout = execFileSync(tool, args, {
        windowsHide: true, encoding: 'utf8', timeout: 20000,
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, TEMP: tempDirectory, TMP: tempDirectory },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
      assert.equal(lines.length, 1, 'Exactly one synthetic metadata result is expected.');
      return { success: true, info: JSON.parse(lines[0]) };
    } catch (error) {
      if (!Number.isInteger(error.status)) throw error;
      return { success: false, status: error.status, stderr: String(error.stderr || '') };
    }
  } finally {
    // Only the new per-invocation directory can be removed. Never clean a
    // caller-supplied directory or the user's shared temporary directory.
    const current = fs.realpathSync(tempDirectory);
    assert.equal(current, tempReal);
    assert.equal(path.dirname(current), tempBase);
    assert.ok(path.basename(current).startsWith(tempPrefix));
    fs.rmSync(current, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}

function selectedIds(info) {
  return info.requested_formats ? info.requested_formats.map(format => format.format_id) : [info.format_id];
}

function assertUnavailable(result) {
  assert.equal(result.success, false);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /requested format.*not available/i);
  assert.doesNotMatch(result.stderr, /unable to download|connection refused|proxyerror/i);
}

test('engine selects 2160p video and separate audio over a lower combined stream', () => {
  const result = select([video('combined1080', 1080, 'mp4', true), audio(), video('video4k', 2160)], selection.selectorForHeight(2160));
  assert.equal(result.success, true);
  assert.equal(result.info.height, 2160);
  assert.deepEqual(selectedIds(result.info), ['video4k', 'audio']);
});

test('engine allows a combined stream only at the requested target height', () => {
  const result = select([video('combined1080', 1080, 'mp4', true), video('combined4k', 2160, 'mp4', true)], selection.selectorForHeight(2160));
  assert.equal(result.success, true);
  assert.equal(result.info.height, 2160);
  assert.deepEqual(selectedIds(result.info), ['combined4k']);
});

test('engine fails instead of replacing 2160p with the only available 1080p stream', () => {
  assertUnavailable(select([video('combined1080', 1080, 'mp4', true)], selection.selectorForHeight(2160)));
});

test('engine fails when the 4K video-only format has no available audio', () => {
  assertUnavailable(select([video('video4k', 2160)], selection.selectorForHeight(2160)));
});

test('automatic selection also fails when the source has only video without audio', () => {
  assertUnavailable(select([video('video4k', 2160)], selection.AUTO_SELECTOR));
});

test('automatic selection prefers combined 1080p over separate 720p video plus audio', () => {
  const result = select([video('video720', 720), audio(), video('combined1080', 1080, 'mp4', true)], selection.AUTO_SELECTOR);
  assert.equal(result.success, true);
  assert.equal(result.info.height, 1080);
  assert.deepEqual(selectedIds(result.info), ['combined1080']);
});

test('resolution wins over MP4 preference when automatic selection has 4K WebM available', () => {
  const result = select([video('combined1080', 1080, 'mp4', true), audio(), video('video4k', 2160)], selection.AUTO_SELECTOR, true);
  assert.equal(result.success, true);
  assert.equal(result.info.height, 2160);
  assert.deepEqual(selectedIds(result.info), ['video4k', 'audio']);
});
