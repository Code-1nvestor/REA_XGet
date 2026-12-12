const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { checkDownload, runDownload, buildArgs } = require('../src/main/download');
const { selectorForHeight } = require('../src/shared/format-selection');

const tools = { node: 'node', ytDlp: 'yt-dlp', ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' };
const url = 'https://example.invalid/watch';
const valid = { success: true, duration: 10, hasAudio: true, hasVideo: true, width: 1280, height: 720 };

function fixture(t, options = {}, probe = async () => valid) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xget-engine-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const task = { taskId: randomUUID(), options: { url, downloadDir: root, ...options }, attempt: 0 };
  const events = [], runs = [];
  function start() {
    task.attempt++;
    const controller = new AbortController();
    const controls = { signal: controller.signal, stage: s => events.push(s), report: p => events.push(p) };
    const result = runDownload(task, controls, {}, tools, {
      exists: () => true, probe,
      spawn(exe, args, { cwd }) {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => child.emit('close', null);
        runs.push({ args, cwd, child });
        return child;
      },
    });
    const { child, cwd, args } = runs.at(-1);
    function write(name, bytes = 'media') { fs.writeFileSync(path.join(cwd, name), bytes); }
    function emit(name) {
      const line = Buffer.from('XGET_FILE:' + JSON.stringify(name) + '\r\n');
      for (const byte of line) child.stdout.emit('data', Buffer.of(byte));
    }
    function close() { child.emit('close', 0); return result; }
    return { child, args, cwd, write, emit, close, abort: () => controller.abort(), result };
  }
  return { root, start, events };
}

test('missing probe blocks media before admission and subtitle-only ignores audio/cover', () => {
  const exists = file => file !== 'ffprobe';
  assert.equal(checkDownload({ url }, {}, tools, exists).code, 'FFPROBE_MISSING');
  const sub = { url, audioOnly: true, embedThumbnail: true, subtitleMode: 'only-subtitle' };
  assert.equal(checkDownload(sub, {}, tools, exists), undefined);
  const args = buildArgs(sub, {}, tools);
  assert.ok(!args.includes('-x') && !args.includes('--embed-thumbnail'));
  assert.deepEqual(args.slice(-2), ['--', url]);
});

test('zero exit cannot succeed with no output, empty file, traversal or intermediate files', async t => {
  for (const name of [null, 'empty.mp4', '../escape.mp4', 'media.mp4.part']) {
    const { root, start } = fixture(t);
    const job = start();
    if (name) {
      job.write(name, name === 'empty.mp4' ? '' : 'x');
      job.emit(name);
    }
    assert.equal((await job.close()).code, 'OUTPUT_MISSING');
    if (name?.startsWith('..')) assert.equal(fs.readFileSync(path.join(root, 'escape.mp4'), 'utf8'), 'x');
  }
});

test('checks every playlist entry before publishing, including audio track', async t => {
  const { root, start } = fixture(t, { playlistIndex: true }, async (_, file) => ({
    ...valid, hasAudio: !file.endsWith('bad.mp4'),
  }));
  const job = start();
  for (const name of ['good.mp4', 'bad.mp4']) { job.write(name); job.emit(name); }
  assert.equal((await job.close()).code, 'MEDIA_INVALID');
  assert.equal(fs.existsSync(path.join(root, 'good.mp4')), false);
});

test('video, duration, exact height, malformed probe and MP3 requirements are enforced', async t => {
  for (const [options, media, code] of [
    [{}, { hasVideo: false }, 'MEDIA_INVALID'],
    [{}, { success: false }, 'MEDIA_INVALID'],
    [{}, { duration: 0 }, 'MEDIA_INVALID'],
    [{ duration: 90 }, {}, 'MEDIA_INCOMPLETE'],
    [{ format: selectorForHeight(1080) }, {}, 'HEIGHT_MISMATCH'],
    [{ audioOnly: true }, { hasVideo: false, audioCodec: 'aac' }, 'MEDIA_INVALID'],
  ]) {
    const job = fixture(t, options, async () => ({ ...valid, ...media })).start();
    job.write('clip.mp4');
    job.emit('clip.mp4');
    assert.equal((await job.close()).code, code);
  }
});

test('only-subtitle needs nonempty subtitle, MP3 and bestaudio accept audio without video', async t => {
  const sub = fixture(t, { subtitleMode: 'only-subtitle' });
  assert.equal((await sub.start().close()).code, 'SUBTITLE_MISSING');
  const job = sub.start();
  job.write('clip.zh.vtt', 'WEBVTT');
  assert.equal((await job.close()).success, true);
  for (const options of [{ audioOnly: true }, { format: 'bestaudio' }]) {
    const audio = fixture(t, options, async () => ({ ...valid, hasVideo: false, audioCodec: 'mp3' })).start();
    audio.write('clip.mp3');
    audio.emit('clip.mp3');
    assert.equal((await audio.close()).success, true);
  }
});

test('pause preserves partials, resume uses same directory, split UTF8 output cannot replace a file', async t => {
  const { root, start, events } = fixture(t);
  const first = start();
  first.write('片.mp4.part');
  first.abort();
  assert.equal((await first.result).code, 'CANCELLED');
  const second = start();
  assert.equal(first.cwd, second.cwd);
  assert.ok(second.args.includes('--continue') && second.args.includes('--part'));
  fs.writeFileSync(path.join(root, '片.mp4'), 'old');
  fs.renameSync(path.join(second.cwd, '片.mp4.part'), path.join(second.cwd, '片.mp4'));
  second.emit('片.mp4');
  const result = await second.close();
  assert.deepEqual(events, ['checking']);
  assert.equal(result.output, path.join(root, '片 (1).mp4'));
  assert.equal(fs.readFileSync(path.join(root, '片.mp4'), 'utf8'), 'old');
});

test('aborting during FFprobe prevents publication', async t => {
  const { root, start } = fixture(t, {}, async (_, __, { signal }) => {
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return valid;
  });
  const job = start();
  job.write('clip.mp4');
  job.emit('clip.mp4');
  const result = job.close();
  await new Promise(setImmediate);
  job.abort();
  assert.equal((await result).code, 'CANCELLED');
  assert.equal(fs.existsSync(path.join(root, 'clip.mp4')), false);
});

test('a crashed worker with a stale marker can never share partial files with a recovered job', async t => {
  const { start } = fixture(t);
  const old = start();
  old.write('video.mp4.part', 'still in use');
  const recovered = start();
  assert.notEqual(recovered.cwd, old.cwd);
  assert.equal(fs.existsSync(path.join(recovered.cwd, 'video.mp4.part')), false);
  recovered.write('video.mp4');
  recovered.emit('video.mp4');
  assert.equal((await recovered.close()).success, true);
  assert.equal(fs.readFileSync(path.join(old.cwd, 'video.mp4.part'), 'utf8'), 'still in use');
  old.abort();
  await old.result;
});
