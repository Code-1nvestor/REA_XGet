const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Scheduler } = require('../src/main/scheduler');

const flush = () => new Promise(setImmediate);
function fixture(limit = 1) {
  const workers = [];
  const s = new Scheduler({
    limit, run: (task, controls) => new Promise((done, fail) => {
      workers.push({ task, ...controls, done, fail });
    }),
  });
  return { s, workers };
}

test('FIFO slots shared across kinds, live changes never terminate existing jobs', async () => {
  const { s, workers } = fixture();
  const a = s.add('download', {});
  const b = s.add('converter', {});
  const c = s.add('download', {});
  assert.equal(b.status, 'waiting');
  assert.equal(workers.length, 1);
  s.setLimit(2);
  assert.deepEqual(workers.map(w => w.task.taskId), [a.taskId, b.taskId]);
  s.setLimit(1);
  workers[0].done({ success: true });
  await flush();
  assert.equal(workers.length, 2);
  assert.equal(workers[1].signal.aborted, false);
  workers[1].fail(new Error('worker failed'));
  await flush();
  assert.equal(workers[2].task.taskId, c.taskId);
  assert.equal(s.list('converter')[0].status, 'failed');
});

test('pause, fast resume and late close do not free a slot early or overwrite new state', async () => {
  const { s, workers } = fixture(2);
  const id = s.add('converter', { input: 'movie' }).taskId;
  assert.equal(s.control('download', 'pause', id), false);
  assert.equal(s.control('converter', 'pause', id), true);
  assert.equal(workers[0].signal.aborted, true);
  assert.equal(s.control('converter', 'resume', id), true);
  assert.equal(s.control('converter', 'resume', id), false);
  assert.equal(workers.length, 1);
  workers[0].done({ success: false });
  await flush();
  assert.equal(workers.length, 2);
  workers[0].report(90);
  workers[0].stage('merging');
  assert.equal(s.list('converter')[0].status, 'converting');
  assert.equal(s.list('converter')[0].progress, 0);
  assert.equal(workers[1].task.options.input, 'movie');
});

test('queued and active removal, failed retry and progress bounds', async () => {
  const { s, workers } = fixture();
  const id = s.add('download', {}).taskId;
  const queued = s.add('converter', {}).taskId;
  assert.equal(s.control('converter', 'remove', queued), true);
  workers[0].report(100);
  assert.equal(s.list('download')[0].progress, 99);
  workers[0].done({ success: false, error: 'test' });
  await flush();
  assert.equal(s.control('download', 'retry', id), true);
  assert.equal(workers[1].task.error, null);
  assert.equal(s.control('download', 'remove', id), true);
  workers[1].done({ success: true });
  await flush();
  assert.equal(s.tasks.size, 0);
  assert.equal(s.running.size, 0);
});

test('daily quota resets at local midnight before admission', t => {
  const license = require('../src/main/license');
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'xget-quota-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 1, 1, 23, 59, 59) });
  license.initDailyCounter(path.join(dir, 'daily.dat'));
  for (let i = 0; i < license.FREE_LIMITS.dailyDownloads; i++) license.incrementDailyCount();
  assert.equal(license.canDownload().allowed, false);
  t.mock.timers.tick(2000);
  assert.equal(license.canDownload().allowed, true);
  assert.equal(license.getDailyCount(), 0);
});

test('database write failure warns once without blocking pause, removal or other workers', async () => {
  const { s, workers } = fixture();
  let warnings = 0;
  s.attachStore({ load: () => [], save() { throw new Error('disk full'); }, close() {} }, () => warnings++);
  const id = s.add('download', {}).taskId;
  s.add('converter', {});
  assert.equal(s.control('download', 'pause', id), true);
  workers[0].done({ success: false });
  await flush();
  assert.equal(workers.length, 2);
  assert.equal(warnings, 1);
});

test('SQLite scheduler restart restores options and progress without auto-running', async t => {
  const { TaskStore } = require('../src/main/task-store');
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'xget-schedule-'));
  const db = path.join(dir, 'tasks.sqlite');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = fixture();
  first.s.attachStore(new TaskStore(db), assert.fail);
  const id = first.s.add('download', { url: 'https://example.org/', downloadDir: dir, format: 'best' }).taskId;
  first.s.add('converter', { jobId: require('node:crypto').randomUUID(), input: path.join(dir, 'clip.mp4'), format: 'mp3' });
  first.workers[0].report(51);
  first.s.closeStore();
  const second = fixture();
  second.s.attachStore(new TaskStore(db), assert.fail);
  assert.equal(second.workers.length, 0);
  assert.equal(second.s.list('converter')[0].status, 'paused');
  const [task] = second.s.list('download');
  assert.equal(task.progress, 51);
  assert.equal(task.status, 'paused');
  assert.equal(second.s.control('download', 'resume', id), true);
  assert.equal(second.workers[0].task.options.url, 'https://example.org/');
  second.workers[0].done({ success: true, output: path.join(dir, 'out.mp4') });
  await flush();
  second.s.closeStore();
  const reopened = new TaskStore(db);
  assert.equal(reopened.load().find(t => t.taskId === id).status, 'completed');
  reopened.close();
});
