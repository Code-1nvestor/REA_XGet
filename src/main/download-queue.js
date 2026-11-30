'use strict';

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');

const RUN_STATES = ['preparing', 'downloading', 'merging', 'checking'];
const PENDING_STATES = new Set(['waiting', ...RUN_STATES]);
const RETRY_STATES = new Set(['paused', 'interrupted', 'failed']);
const ALL_STATES = new Set([...PENDING_STATES, ...RETRY_STATES, 'completed']);

const REQUEST_STRINGS = ['url', 'title', 'format', 'downloadDir', 'subtitleMode', 'subtitleLang'];
const REQUEST_FLAGS = ['audioOnly', 'embedThumbnail', 'browserAuth'];
const RESULT_STRINGS = ['code', 'error', 'action', 'reason', 'notice'];
const HISTORY_WRITE_WARNING = '任务状态暂未保存，重启后记录可能未更新。';

function copyRequest(request, includeThumbnail = true) {
  const copy = {};
  for (const key of REQUEST_STRINGS) {
    if (typeof request[key] === 'string') copy[key] = request[key];
  }
  for (const key of REQUEST_FLAGS) {
    if (typeof request[key] === 'boolean') copy[key] = request[key];
  }
  if (Number.isFinite(request.duration) && request.duration >= 0) copy.duration = request.duration;
  if (Number.isSafeInteger(request.playlistPosition) && request.playlistPosition > 0) copy.playlistPosition = request.playlistPosition;
  if (includeThumbnail && typeof request.thumb === 'string') copy.thumb = request.thumb;
  return copy;
}

function copyResult(result = {}) {
  const copy = {};
  for (const key of RESULT_STRINGS) {
    if (typeof result[key] === 'string') copy[key] = result[key];
  }
  if (result.licenseBlocked === true) copy.licenseBlocked = true;
  copy.artifacts = [];
  if (Array.isArray(result.artifacts)) {
    for (const artifact of result.artifacts) {
      if (typeof artifact?.path !== 'string' || typeof artifact.kind !== 'string') continue;
      const item = { path: artifact.path, kind: artifact.kind };
      if (typeof artifact.format === 'string') item.format = artifact.format;
      if (Number.isSafeInteger(artifact.height) && artifact.height > 0) item.height = artifact.height;
      copy.artifacts.push(item);
    }
  }
  return copy;
}

const interrupted = {
  code: 'INTERRUPTED',
  error: '上次退出时下载未完成。',
  action: '可以手动重试。',
};

class DownloadQueue {
  constructor({ getLimit, run, onChange = () => {}, onError = () => {}, now = Date.now }) {
    this.getLimit = getLimit;
    this.run = run;
    this.onChange = onChange;
    this.onError = onError;
    this.now = now;
    this.tasks = new Map();
    this.waiting = new Set();
    this.active = new Map();
    this.filePath = null;
    this.historyRequired = false;
    this.closed = false;
  }

  load(filePath) {
    if (!filePath) return true;
    if (this.tasks.size || this.closed || this.historyRequired) throw new Error('Load download history before using the queue');
    this.historyRequired = true;
    try {
      const snapshot = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (snapshot?.version !== 1 || !Array.isArray(snapshot.tasks)) throw new Error('Invalid download history');
      let invalid = false;
      let recovered = false;
      for (const record of snapshot.tasks) {
        if (typeof record?.taskId !== 'string' || !record.taskId || typeof record.request?.url !== 'string' ||
            !record.request.url || !ALL_STATES.has(record.status) || this.tasks.has(record.taskId)) {
          invalid = true;
          continue;
        }
        const pending = PENDING_STATES.has(record.status);
        recovered ||= pending;
        this.tasks.set(record.taskId, {
          taskId: record.taskId,
          request: copyRequest(record.request, false),
          createdAt: Number.isSafeInteger(record.createdAt) && record.createdAt >= 0 ? record.createdAt : 0,
          status: pending ? 'interrupted' : record.status,
          progress: record.status === 'completed' ? 100 : 0,
          result: copyResult(pending ? interrupted : record.result || {}),
        });
      }
      if (invalid) {
        this.reportError(new Error('Invalid download history records'), 'load');
        return false; // Keep the original file available for recovery.
      }
      this.filePath = filePath;
      return !recovered || this.save();
    } catch (error) {
      if (error.code === 'ENOENT') {
        this.filePath = filePath;
        return true;
      }
      this.reportError(error, 'load');
      return false;
    }
  }

  save(records = this.tasks.values()) {
    if (!this.historyRequired) return true;
    if (!this.filePath) return false;
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    let created = false;
    try {
      const tasks = Array.from(records, task => ({
        taskId: task.taskId,
        createdAt: task.createdAt,
        request: copyRequest(task.request, false),
        status: task.status,
        result: task.result,
      }));
      const descriptor = fs.openSync(temporary, 'wx', 0o600);
      created = true;
      try {
        fs.writeFileSync(descriptor, JSON.stringify({ version: 1, tasks }), 'utf8');
        fs.fsyncSync(descriptor);
      } finally {
        fs.closeSync(descriptor);
      }
      fs.renameSync(temporary, this.filePath);
      created = false;
      for (const task of this.tasks.values()) delete task.historyWarning;
      return true;
    } catch (error) {
      this.reportError(error, 'save');
      return false;
    } finally {
      if (created) {
        try { fs.unlinkSync(temporary); } catch (error) { this.reportError(error, 'save'); }
      }
    }
  }

  reportError(error, operation) {
    try { this.onError(error, operation); } catch { /* Reporting must not interrupt scheduling. */ }
  }

  publicTask(task) {
    const result = copyResult(task.result);
    if (task.historyWarning) result.notice = [result.notice, HISTORY_WRITE_WARNING].filter(Boolean).join(' ');
    return {
      ...copyRequest(task.request),
      taskId: task.taskId,
      createdAt: task.createdAt,
      status: task.status,
      progress: task.progress,
      speedBytesPerSecond: task.status === 'downloading' ? (task.speedBytesPerSecond ?? null) : null,
      ...result,
    };
  }

  emit(task, kind = 'upsert') {
    try { this.onChange(this.publicTask(task), kind); } catch (error) { this.reportError(error, 'notify'); }
  }

  enqueue(request) {
    if (this.closed) throw new Error('Download queue is closed');
    if (typeof request?.url !== 'string' || !request.url) throw new TypeError('Download URL is required');
    const task = {
      taskId: randomUUID(),
      request: copyRequest(request),
      createdAt: this.now(),
      status: 'waiting',
      progress: 0,
      result: {},
    };
    this.tasks.set(task.taskId, task);
    if (!this.save()) {
      this.tasks.delete(task.taskId);
      return null;
    }
    this.waiting.add(task.taskId);
    this.emit(task);
    this.pump();
    return this.publicTask(task);
  }

  list() {
    return Array.from(this.tasks.values(), task => this.publicTask(task)).reverse();
  }

  get(id) {
    const task = this.tasks.get(id);
    return task ? this.publicTask(task) : null;
  }

  counts() {
    let active = 0;
    let paused = 0;
    let waiting = 0;
    for (const { status } of this.tasks.values()) {
      if (RUN_STATES.includes(status)) active++;
      if (status === 'paused') paused++;
      if (status === 'waiting') waiting++;
    }
    return { active, paused, waiting };
  }

  stop(tasks, status, result = {}) {
    for (const task of tasks) {
      this.waiting.delete(task.taskId);
      task.status = status;
      task.result = copyResult(result);
      this.active.get(task.taskId)?.controller.abort();
    }
    if (tasks.length) {
      if (!this.save()) for (const task of tasks) task.historyWarning = true;
      for (const task of tasks) this.emit(task);
    }
    return tasks.length;
  }

  pause(id) {
    const task = this.tasks.get(id);
    return !!task && PENDING_STATES.has(task.status) && !!this.stop([task], 'paused');
  }

  pauseAll() {
    return this.stop(Array.from(this.tasks.values()).filter(task => PENDING_STATES.has(task.status)), 'paused');
  }

  retry(id) {
    const task = this.tasks.get(id);
    if (this.closed || !task || !RETRY_STATES.has(task.status)) return false;
    const waiting = { ...task, status: 'waiting', progress: 0, result: {} };
    const snapshot = Array.from(this.tasks.values(), record => record === task ? waiting : record);
    if (!this.save(snapshot)) return false;
    Object.assign(task, { status: waiting.status, progress: waiting.progress, result: waiting.result });
    this.waiting.add(id);
    this.emit(task);
    this.pump();
    return true;
  }

  remove(id) {
    const task = this.tasks.get(id);
    if (!task) return false;
    if (!this.save(Array.from(this.tasks.values()).filter(record => record !== task))) return false;
    this.waiting.delete(id);
    this.tasks.delete(id);
    this.active.get(id)?.controller.abort();
    this.emit(task, 'remove');
    return true;
  }

  revoke(predicate, result) {
    const revoked = Array.from(this.tasks.values()).filter(task =>
      PENDING_STATES.has(task.status) && predicate(copyRequest(task.request), this.publicTask(task)));
    return this.stop(revoked, 'failed', result);
  }

  pump() {
    if (this.closed) return;
    const configured = Number(this.getLimit());
    const limit = Number.isInteger(configured) ? Math.max(1, Math.min(5, configured)) : 1;
    for (const id of this.waiting) {
      if (this.closed || this.active.size >= limit) break;
      if (this.active.has(id)) continue; // A paused attempt may still be cleaning up.
      this.waiting.delete(id);
      this.start(this.tasks.get(id));
    }
  }

  start(task) {
    const { taskId } = task;
    const controller = new AbortController();
    const { signal } = controller;
    const isCurrent = () => !signal.aborted && this.active.get(taskId)?.controller === controller;
    task.speedBytesPerSecond = null;
    const progress = (percent, bytesPerSecond) => {
      if (!isCurrent() || task.status !== 'downloading') return;
      const value = Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : task.progress;
      const speed = Number.isFinite(bytesPerSecond) && bytesPerSecond >= 0 ? bytesPerSecond : null;
      if (value === task.progress && speed === task.speedBytesPerSecond) return;
      task.progress = value;
      task.speedBytesPerSecond = speed;
      this.emit(task);
    };
    const status = next => {
      const currentStage = RUN_STATES.indexOf(task.status);
      if (!isCurrent() || currentStage < 0 || RUN_STATES.indexOf(next) <= currentStage) return;
      task.status = next;
      this.emit(task);
    };
    const done = Promise.resolve().then(async () => {
      if (signal.aborted) return;
      let result;
      try {
        result = await this.run(copyRequest(task.request), { signal, progress, status, taskId });
      } catch (error) {
        if (signal.aborted) return;
        this.reportError(error, 'run');
      }
      if (signal.aborted) return;
      task.status = result?.success ? 'completed' : 'failed';
      if (result?.success) task.progress = 100;
      task.result = copyResult(result || { code: 'UNKNOWN', error: '下载任务未能完成。' });
      if (!this.save()) task.historyWarning = true;
      this.emit(task);
    }).finally(() => {
      this.active.delete(taskId);
      this.pump();
    });
    this.active.set(taskId, { controller, done });
    task.status = 'preparing';
    this.emit(task);
  }

  shutdown() {
    if (!this.closed) {
      this.closed = true;
      this.stop(Array.from(this.tasks.values()).filter(task => PENDING_STATES.has(task.status)), 'interrupted', interrupted);
    }
    return Promise.allSettled(Array.from(this.active.values(), active => active.done)).then(() => undefined);
  }
}

module.exports = { DownloadQueue };
