'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setImmediate: tick } = require('node:timers/promises');
const { test } = require('node:test');
const { DownloadQueue } = require('../src/main/download-queue');

function harness(getLimit = () => 1, onError) {
  const attempts = [];
  const events = [];
  const queue = new DownloadQueue({
    getLimit,
    onError,
    onChange(task, kind) { events.push({ task, kind }); },
    run(request, controls) {
      return new Promise(resolve => attempts.push({ request, ...controls, resolve }));
    },
  });
  return { queue, attempts, events };
}

function request(key, options = {}) {
  return { url: `https://example.test/${key}`, title: key, ...options };
}

function historyPath(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xget-queue-test-'));
  t.after(() => {
    for (const file of fs.readdirSync(directory)) fs.unlinkSync(path.join(directory, file));
    fs.rmdirSync(directory);
  });
  return path.join(directory, 'tasks.json');
}

const completed = { success: true, artifacts: [{ path: 'video.mp4', kind: 'video', format: 'mp4', height: 2160 }] };
const failed = { success: false, code: 'UNKNOWN', error: '下载失败。', reason: 'DISK_FULL' };

test('limit one starts FIFO and releasing a slot starts the next task', async () => {
  const { queue, attempts, events } = harness();
  const first = queue.enqueue(request('first'));
  const second = queue.enqueue(request('second'));
  const third = queue.enqueue(request('third'));
  await tick();
  assert.deepEqual(attempts.map(a => a.taskId), [first.taskId]);
  assert.deepEqual(queue.counts(), { active: 1, paused: 0, waiting: 2 });

  attempts[0].status('downloading');
  attempts[0].progress(45.5, 1024);
  attempts[0].progress(45.5, 2048);
  assert.equal(events.at(-1).task.speedBytesPerSecond, 2048);
  attempts[0].progress(NaN, 0);
  assert.equal(queue.get(first.taskId).speedBytesPerSecond, 0);
  assert.equal(queue.get(first.taskId).progress, 45.5);
  attempts[0].progress(45.5, NaN);
  assert.equal(queue.get(first.taskId).speedBytesPerSecond, null);
  attempts[0].progress(45.5, 1024);
  attempts[0].status('merging');
  attempts[0].progress(90, 1024);
  assert.equal(queue.get(first.taskId).speedBytesPerSecond, null);
  attempts[0].status('downloading'); // A late message may not move the stage backwards.
  assert.equal(queue.get(first.taskId).status, 'merging');
  assert.equal(queue.get(first.taskId).progress, 45.5);

  attempts[0].resolve(completed);
  await tick();
  assert.deepEqual(attempts.map(a => a.taskId), [first.taskId, second.taskId]);
  assert.deepEqual(queue.get(first.taskId).artifacts, completed.artifacts);
  assert.equal(queue.get(first.taskId).progress, 100);
  assert.equal(queue.get(third.taskId).status, 'waiting');
  assert.ok(events.some(event => event.task.taskId === first.taskId && event.task.status === 'completed'));

  attempts[1].resolve(failed);
  await tick();
  assert.equal(queue.get(second.taskId).reason, 'DISK_FULL');
  assert.equal(attempts[2].taskId, third.taskId);
  attempts[2].resolve(completed);
  await queue.shutdown();
});

test('removing work during preparation aborts yet holds the slot until cleanup finishes', async () => {
  const { queue, attempts, events } = harness();
  const first = queue.enqueue(request('authorization'));
  const next = queue.enqueue(request('next'));
  await tick();
  assert.equal(queue.remove(first.taskId), true);
  assert.equal(attempts[0].signal.aborted, true);
  assert.equal(queue.get(first.taskId), null);
  attempts[0].status('downloading');
  await tick();
  assert.equal(attempts.length, 1);
  assert.equal(queue.get(next.taskId).status, 'waiting');
  attempts[0].resolve(completed);
  await tick();
  assert.equal(attempts[1].taskId, next.taskId);
  assert.equal(events.filter(e => e.task.taskId === first.taskId).at(-1).kind, 'remove');
  attempts[1].resolve(completed);
  await queue.shutdown();
});

test('pause and retry keep the task ID and ignore the older attempt result', async () => {
  const { queue, attempts } = harness();
  const task = queue.enqueue(request('restart'));
  await tick();
  attempts[0].status('downloading');
  attempts[0].progress(5, 12345);
  assert.equal(queue.pause(task.taskId), true);
  assert.equal(queue.get(task.taskId).status, 'paused');
  assert.equal(queue.get(task.taskId).speedBytesPerSecond, null);
  assert.equal(queue.retry(task.taskId), true);
  assert.equal(queue.get(task.taskId).status, 'waiting');
  await tick();
  assert.equal(attempts.length, 1);
  attempts[0].resolve(failed);
  await tick();
  assert.equal(attempts[1].taskId, task.taskId);
  assert.equal(queue.get(task.taskId).status, 'preparing');
  attempts[1].status('downloading');
  attempts[0].progress(77, 9876);
  assert.equal(queue.get(task.taskId).speedBytesPerSecond, null);
  attempts[1].resolve(completed);
  await tick();
  assert.equal(queue.get(task.taskId).status, 'completed');
  assert.equal(queue.retry(task.taskId), false);
});

test('revocation stops matching active and queued tasks, leaving other tasks eligible', async () => {
  const { queue, attempts } = harness();
  const first = queue.enqueue(request('first', { browserAuth: true }));
  const second = queue.enqueue(request('second', { browserAuth: true }));
  const anonymous = queue.enqueue(request('anonymous'));
  await tick();
  const revoked = { code: 'BROWSER_AUTH_REVOKED', error: '浏览器授权已撤销。' };
  const seen = [];
  assert.equal(queue.revoke((input, task) => {
    seen.push(task.taskId);
    return input.browserAuth === true;
  }, revoked), 2);
  assert.deepEqual(seen, [first.taskId, second.taskId, anonymous.taskId]);
  assert.equal(attempts[0].signal.aborted, true);
  attempts[0].resolve(failed);
  await tick();
  assert.equal(attempts[1].taskId, anonymous.taskId);
  assert.equal(queue.get(first.taskId).code, revoked.code);
  assert.equal(queue.get(second.taskId).code, revoked.code);
  attempts[1].resolve(completed);
  await tick();
});

test('changing the limit and pausing all does not release a slot until each runner settles', async () => {
  let limit = 1;
  const { queue, attempts } = harness(() => limit);
  queue.enqueue(request('first'));
  queue.enqueue(request('second'));
  queue.enqueue(request('third'));
  limit = 2;
  queue.pump();
  await tick();
  assert.equal(attempts.length, 2);
  assert.equal(queue.pauseAll(), 3);
  assert.deepEqual(queue.counts(), { active: 0, paused: 3, waiting: 0 });
  for (const attempt of attempts) {
    assert.equal(attempt.signal.aborted, true);
    attempt.resolve(failed);
  }
  await tick();
  assert.equal(attempts.length, 2);
  assert.ok(queue.list().every(task => task.status === 'paused'));
});

test('load after an unplanned exit keeps completed outputs and does not auto-restart pending jobs', async t => {
  const file = historyPath(t);
  const { queue, attempts } = harness();
  assert.equal(queue.load(file), true);
  const first = queue.enqueue(request('history', {
    downloadDir: 'old-output',
    playlistPosition: 7,
    proxy: { password: 'unpersisted-proxy' },
    cookies: 'unpersisted-cookies',
    thumb: 'https://example.test/unpersisted-thumb',
  }));
  await tick();
  attempts[0].resolve(completed);
  await tick();
  const active = queue.enqueue(request('active'));
  const waiting = queue.enqueue(request('waiting'));
  await tick();
  const persisted = fs.readFileSync(file, 'utf8');
  assert.equal(persisted.includes('unpersisted'), false);
  assert.ok(first.createdAt > 0);

  const recovered = harness();
  assert.equal(recovered.queue.load(file), true);
  await tick();
  assert.equal(recovered.attempts.length, 0);
  assert.deepEqual(recovered.queue.get(first.taskId).artifacts, completed.artifacts);
  assert.equal(recovered.queue.get(first.taskId).downloadDir, 'old-output');
  assert.equal(recovered.queue.get(first.taskId).playlistPosition, 7);
  assert.equal(recovered.queue.get(first.taskId).createdAt, first.createdAt);
  assert.equal(recovered.queue.get(active.taskId).status, 'interrupted');
  assert.equal(recovered.queue.get(waiting.taskId).status, 'interrupted');
  assert.equal(recovered.queue.retry(waiting.taskId), true);
  await tick();
  assert.equal(recovered.attempts[0].taskId, waiting.taskId);

  recovered.attempts[0].resolve(completed);
  await tick();
  const nextSession = harness();
  nextSession.queue.load(file);
  assert.equal(nextSession.queue.get(waiting.taskId).status, 'completed');
  assert.equal(nextSession.queue.get(active.taskId).status, 'interrupted');
});

test('shutdown marks unfinished tasks synchronously and drains aborted running jobs', async t => {
  const file = historyPath(t);
  const { queue, attempts } = harness();
  queue.load(file);
  const active = queue.enqueue(request('active'));
  const waiting = queue.enqueue(request('waiting'));
  await tick();
  let drained = false;
  const stopped = queue.shutdown().then(() => { drained = true; });
  assert.equal(attempts[0].signal.aborted, true);
  assert.equal(queue.get(active.taskId).status, 'interrupted');
  assert.equal(queue.get(waiting.taskId).status, 'interrupted');
  assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).tasks.every(task => task.status === 'interrupted'));
  assert.equal(queue.retry(waiting.taskId), false);
  await tick();
  assert.equal(drained, false);
  attempts[0].resolve(failed);
  await stopped;
  assert.equal(drained, true);
  assert.equal(attempts.length, 1);
});

test('unreadable history stays untouched and storage errors are reported', async t => {
  const file = historyPath(t);
  fs.writeFileSync(file, '{interrupted-write', 'utf8');
  const errors = [];
  const { queue, attempts } = harness(() => 1, (_error, phase) => errors.push(phase));
  assert.equal(queue.load(file), false);
  assert.equal(queue.enqueue(request('new')), null);
  await tick();
  assert.equal(attempts.length, 0);
  assert.deepEqual(queue.list(), []);
  assert.deepEqual(errors, ['load']);
  assert.equal(fs.readFileSync(file, 'utf8'), '{interrupted-write');
});

test('a failed history publish preserves the preceding snapshot', async t => {
  const file = historyPath(t);
  const errors = [];
  const { queue, attempts } = harness(() => 1, (_error, phase) => errors.push(phase));
  queue.load(file);
  const previousTask = queue.enqueue(request('previous'));
  const previous = fs.readFileSync(file, 'utf8');
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('simulated rename failure'); });
  assert.equal(queue.enqueue(request('next')), null);
  assert.equal(queue.remove(previousTask.taskId), false);
  assert.deepEqual(errors, ['save', 'save']);
  assert.equal(fs.readFileSync(file, 'utf8'), previous);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['tasks.json']);
  await tick();
  attempts[0].resolve(failed);
  await tick();
  assert.match(queue.get(previousTask.taskId).notice, /任务状态暂未保存/);
  assert.equal(queue.retry(previousTask.taskId), false);
  assert.equal(queue.get(previousTask.taskId).status, 'failed');
  assert.equal(fs.readFileSync(file, 'utf8'), previous);

  rename.mock.restore();
  assert.equal(queue.retry(previousTask.taskId), true);
  await tick();
  assert.equal(queue.get(previousTask.taskId).notice, undefined);
  attempts[1].resolve(completed);
  await tick();
  assert.equal(queue.get(previousTask.taskId).status, 'completed');
});
