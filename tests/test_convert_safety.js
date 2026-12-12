'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { convertFile, probeFile, cancelTask } = require('../src/main/converter');
const { STAGE_PREFIX } = require('../src/main/safe-output');

const ffmpeg = path.resolve(__dirname, '../resources/ffmpeg/ffmpeg.exe');
const ffprobe = path.resolve(__dirname, '../resources/ffmpeg/ffprobe.exe');
const { spawn } = cp;

function sample(t, { audio = true, seconds = 1 } = {}) {
  const base = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(base, 'xget-convert-safe-'));
  t.after(() => {
    const real = fs.realpathSync.native(root);
    assert.equal(real, root);
    assert.equal(path.dirname(real), base);
    assert.ok(path.basename(real).startsWith('xget-convert-safe-'));
    fs.rmSync(real, { recursive: true, maxRetries: 3, retryDelay: 100 });
  });
  const input = path.join(root, '示例 clip.mp4');
  const old = path.join(root, '示例 clip (1).mp4');
  const subtitle = path.join(root, '字幕 sample.srt');
  cp.execFileSync(ffmpeg, [
    '-n', '-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=320x180:r=25',
    ...(audio ? ['-f', 'lavfi', '-i', 'sine=frequency=440'] : []),
    '-t', String(seconds), '-c:v', 'mpeg4', '-c:a', 'aac', input,
  ], { timeout: 15000, windowsHide: true });
  fs.writeFileSync(old, 'keep', { flag: 'wx' });
  fs.writeFileSync(subtitle, '1\n00:00:00,000 --> 00:00:00,900\nSample\n', { flag: 'wx' });
  const before = [input, old, subtitle].map(file => [file, fs.readFileSync(file)]);
  function verifyFiles(outputs = []) {
    for (const [file, bytes] of before) assert.deepEqual(fs.readFileSync(file), bytes);
    const expected = [...before.map(([file]) => file), ...outputs].map(file => path.basename(file));
    assert.deepEqual(fs.readdirSync(root).sort(), expected.sort());
  }
  return { input, subtitle, root, verifyFiles };
}

test('parallel same-format conversions keep the source and numbered output, including soft and burned subtitles', async t => {
  const { input, subtitle, verifyFiles } = sample(t);
  const [soft, burn] = await Promise.all(['soft', 'burn'].map(subtitleMode =>
    convertFile(ffmpeg, ffprobe, { input, format: 'mp4', subtitle, subtitleMode })));
  assert.ok(soft.success, soft.error);
  assert.ok(burn.success, burn.error);
  const outputs = [soft.output, burn.output];
  assert.deepEqual(outputs.map(file => path.basename(file)).sort(), ['示例 clip (2).mp4', '示例 clip (3).mp4']);
  assert.equal((await probeFile(ffprobe, soft.output)).hasSubtitle, true);
  assert.equal((await probeFile(ffprobe, burn.output)).hasSubtitle, false);
  // 白字烧入黑底样片后，画面上应有明显的亮像素。
  const frame = cp.execFileSync(ffmpeg, [
    '-v', 'error', '-i', burn.output, '-ss', '0.4', '-frames:v', '1', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1',
  ], { timeout: 15000, windowsHide: true });
  assert.ok(frame.some(pixel => pixel > 170));
  verifyFiles(outputs);
});

test('audio extraction and silent video conversion keep the expected streams', async t => {
  const sound = sample(t);
  const silent = sample(t, { audio: false });
  const audio = await convertFile(ffmpeg, ffprobe, { input: sound.input, format: 'mp3' });
  assert.ok(audio.success, audio.error);
  const track = await probeFile(ffprobe, audio.output);
  assert.ok(track.hasAudio && !track.hasVideo);
  sound.verifyFiles([audio.output]);
  const outputs = [];
  for (const format of ['mkv', 'mov', 'avi']) {
    const result = await convertFile(ffmpeg, ffprobe, { input: silent.input, format });
    assert.ok(result.success, result.error);
    const info = await probeFile(ffprobe, result.output);
    assert.ok(info.hasVideo && !info.hasAudio);
    outputs.push(result.output);
  }
  silent.verifyFiles(outputs);
});

test('cancelling a running encoder waits for it to close and leaves no partial output', { timeout: 20000 }, async t => {
  const { input, verifyFiles } = sample(t, { seconds: 4 });
  // 只在测试中限制实际 FFmpeg 按实时速度读入，确保能在中途收到进度。
  let encoder, temporary, cancelledAt;
  t.mock.method(cp, 'spawn', (file, args, options) => {
    if (file !== ffmpeg) return spawn(file, args, options);
    temporary = args.at(-1);
    assert.ok(path.basename(path.dirname(temporary)).startsWith(STAGE_PREFIX));
    encoder = spawn(file, ['-re', '-stats_period', '0.1', ...args.slice(0, -1), '-tune', 'zerolatency', temporary], options);
    return encoder;
  });
  const result = await convertFile(ffmpeg, ffprobe, { input, format: 'mp4' }, ({ taskId, seconds, duration }) => {
    if (!cancelledAt && seconds > 0 && seconds < duration && fs.existsSync(temporary)) {
      cancelledAt = seconds;
      cancelTask(taskId);
    }
  });
  assert.ok(cancelledAt > 0 && cancelledAt < 4, JSON.stringify(result));
  assert.equal(result.code, 'CANCELLED');
  assert.ok(encoder.exitCode !== null || encoder.signalCode !== null);
  assert.equal(cancelTask(result.taskId), false);
  verifyFiles();
});

test('a real FFmpeg failure leaves the original video, subtitle and old output intact', async t => {
  const { input, root, verifyFiles } = sample(t);
  const result = await convertFile(ffmpeg, ffprobe, {
    input, format: 'mp4', subtitleMode: 'soft', subtitle: path.join(root, 'missing.srt'),
  });
  assert.equal(result.success, false);
  assert.match(result.error, /^转换失败/);
  verifyFiles();
});

test('an encoder reporting success with invalid data, missing audio or missing requested subtitles cannot publish', async t => {
  const { input, subtitle, verifyFiles } = sample(t);
  let fakeOutput = Buffer.from('not a movie');
  t.mock.method(cp, 'spawn', (file, args, options) => {
    if (file !== ffmpeg) return spawn(file, args, options);
    fs.writeFileSync(args.at(-1), fakeOutput, { flag: 'wx' });
    return spawn(process.execPath, ['-e', 'process.exit(0)'], options);
  });
  const job = { input, format: 'mp4', subtitle, subtitleMode: 'soft' };
  const corrupt = await convertFile(ffmpeg, ffprobe, job);
  assert.equal(corrupt.success, false);
  assert.match(corrupt.error, /校验转换结果失败/);
  const silent = sample(t, { audio: false });
  fakeOutput = fs.readFileSync(silent.input);
  const lostAudio = await convertFile(ffmpeg, ffprobe, job);
  assert.equal(lostAudio.success, false);
  assert.match(lostAudio.error, /缺少音频/);
  silent.verifyFiles();
  fakeOutput = fs.readFileSync(input);
  const missing = await convertFile(ffmpeg, ffprobe, job);
  assert.equal(missing.success, false);
  assert.match(missing.error, /缺少软字幕/);
  verifyFiles();
});

test('the original input path stays reserved if the source is moved while checking the output', async t => {
  const { input, root, verifyFiles } = sample(t);
  const moved = path.join(root, 'moved-by-user.mp4');
  t.mock.method(cp, 'spawn', (file, args, options) => {
    if (file === ffprobe && args.at(-1) !== input) fs.renameSync(input, moved);
    return spawn(file, args, options);
  });
  const result = await convertFile(ffmpeg, ffprobe, { input, format: 'mp4' });
  assert.ok(result.success, result.error);
  assert.equal(fs.existsSync(input), false);
  assert.equal(path.basename(result.output), '示例 clip (2).mp4');
  fs.renameSync(moved, input);
  verifyFiles([result.output]);
});

for (const action of ['cancel', 'modify']) {
  test('output verification rejects a late ' + action + ' before publication', async t => {
    const { input, verifyFiles } = sample(t);
    const controller = new AbortController();
    let reached = false;
    t.mock.method(cp, 'spawn', (file, args, options) => {
      const child = spawn(file, args, options);
      const target = args.at(-1);
      if (file === ffprobe && target !== input) {
        child.once('close', () => {
          reached = true;
          if (action === 'cancel') controller.abort();
          else fs.appendFileSync(target, 'changed after probe');
        });
      }
      return child;
    });
    const result = await convertFile(ffmpeg, ffprobe, { input, format: 'mp4', signal: controller.signal });
    assert.ok(reached, result.error);
    assert.equal(result.success, false);
    if (action === 'cancel') assert.equal(result.code, 'CANCELLED');
    else assert.match(result.error, /保存转换结果失败/);
    verifyFiles();
  });
}
