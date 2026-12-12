const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { convertFile, probeFile, cancelTask } = require('../src/main/converter');
const { publishFile } = require('../src/main/file-safety');

const executable = name => process.platform === 'win32'
  ? path.resolve(__dirname, '../resources/ffmpeg', name + '.exe') : name;
const ffmpeg = executable('ffmpeg');
const ffprobe = executable('ffprobe');

function sample(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xget 文件-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, '视频 A.mp4');
  execFileSync(ffmpeg, ['-v', 'error', '-nostdin', '-n', '-f', 'lavfi', '-i', 'color=size=96x64:duration=0.4',
    '-f', 'lavfi', '-i', 'sine=duration=0.4', '-c:v', 'libx264', '-c:a', 'aac', input]);
  return { input, dir };
}

test('concurrent conversion never replaces source, existing output or another job', async t => {
  const { input, dir } = sample(t);
  const original = fs.readFileSync(input);
  const old = path.join(dir, '视频 A (1).mp4');
  fs.writeFileSync(old, 'keep');
  const jobs = await Promise.all([1, 2].map(() => convertFile(ffmpeg, ffprobe, { input, format: 'mp4' })));
  assert.deepEqual(jobs.map(r => path.basename(r.output)).sort(), ['视频 A (2).mp4', '视频 A (3).mp4']);
  for (const result of jobs) assert.ok((await probeFile(ffprobe, result.output)).hasAudio);
  assert.deepEqual(fs.readFileSync(input), original);
  assert.equal(fs.readFileSync(old, 'utf8'), 'keep');
  assert.equal(fs.readdirSync(dir).length, 4);
});

test('existing different-format destination is preserved and publication refuses empty files', async t => {
  const { input, dir } = sample(t);
  const old = path.join(dir, '视频 A.mp3');
  fs.writeFileSync(old, '');
  await assert.rejects(publishFile(old, input));
  const r = await convertFile(ffmpeg, ffprobe, { input, format: 'mp3' });
  assert.equal(path.basename(r.output), '视频 A (1).mp3');
  assert.equal(fs.statSync(old).size, 0);
  assert.ok((await probeFile(ffprobe, r.output)).hasAudio);
});

test('missing tool, probe cancellation or FFmpeg error publishes nothing', async t => {
  const { input, dir } = sample(t);
  const missing = path.join(dir, 'missing.exe');
  const job = { input, format: 'mp3', jobId: 'job1' };
  assert.equal((await convertFile(ffmpeg, missing, job)).success, false);
  const pending = convertFile(ffmpeg, ffprobe, job);
  assert.equal(cancelTask(job.jobId), true);
  assert.match((await pending).error, /停止/);
  assert.equal((await convertFile(missing, ffprobe, job)).success, false);
  assert.equal((await convertFile(ffmpeg, ffprobe, { ...job, format: 'mp4', subtitle: missing, subtitleMode: 'soft' })).success, false);
  assert.deepEqual(fs.readdirSync(dir), [path.basename(input)]);
});

test('soft and burned subtitles handle quotes and filter punctuation in selected filenames', async t => {
  const { input, dir } = sample(t);
  const subtitle = path.join(dir, "片名's [测试],字幕.srt");
  fs.writeFileSync(subtitle, '1\n00:00:00,000 --> 00:00:00,300\nSample\n');
  for (const subtitleMode of ['soft', 'burn']) {
    const r = await convertFile(ffmpeg, ffprobe, { input, format: 'mp4', subtitle, subtitleMode });
    assert.equal(r.success, true, r.error);
    const metadata = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-show_streams', '-of', 'json', r.output]));
    assert.equal(metadata.streams.some(s => s.codec_type === 'subtitle'), subtitleMode === 'soft');
  }
  assert.equal(fs.readdirSync(dir).some(n => n.startsWith('.xget-')), false);
});
