const { randomUUID } = require('node:crypto');

const ACTIVE = new Set(['downloading', 'merging', 'checking', 'converting']);

class Scheduler {
  constructor({ limit, run, notify = () => {}, progress = () => {} }) {
    this.tasks = new Map();
    this.running = new Map();
    this.queue = [];
    this.lastSaved = new Map();
    this.run = run;
    this.notify = notify;
    this.progress = progress;
    this.setLimit(limit);
  }

  attachStore(store, onError) {
    const recovered = store.load();
    for (const task of recovered) this.tasks.set(task.taskId, task);
    this.store = store;
    this.onStoreError = onError;
  }

  closeStore() {
    const store = this.store;
    this.store = null;
    store?.close();
  }

  persist(task, remove = false) {
    if (!this.store) return;
    try {
      if (remove) this.store.remove(task.taskId);
      else this.store.save(task);
    } catch {
      // A disk failure must not strand a worker or make a failed save look durable.
      try { this.closeStore(); } catch { /* already disabled */ }
      this.onStoreError();
    }
  }

  setLimit(limit) {
    this.limit = Number.isInteger(limit) && limit > 0 && limit <= 5 ? limit : 3;
    this.drain();
  }

  list(kind) {
    return [...this.tasks.values()].filter(t => t.kind === kind);
  }

  update(task, changes) {
    const next = { ...task, ...changes, revision: task.revision + 1 };
    this.persist(next);
    this.lastSaved.delete(task.taskId);
    this.tasks.set(task.taskId, next);
    this.notify(next);
  }

  add(kind, options) {
    const taskId = randomUUID();
    const task = { taskId, kind, options, attempt: 0, revision: 0, progress: 0 };
    this.enqueue(task);
    return this.tasks.get(taskId);
  }

  enqueue(task) {
    this.update(task, { status: 'waiting', progress: 0, error: null, code: null, action: null });
    this.queue.push(task.taskId);
    this.drain();
  }

  control(kind, action, id) {
    const task = this.tasks.get(id);
    if (!task || task.kind !== kind) return false;
    if (action === 'resume' && task.status === 'paused' || action === 'retry' && task.status === 'failed') {
      this.enqueue(task);
      return true;
    }
    if (action === 'remove') {
      this.persist(task, true);
      this.lastSaved.delete(id);
      this.tasks.delete(id);
    } else if (action === 'pause' && (task.status === 'waiting' || ACTIVE.has(task.status))) {
      this.update(task, { status: 'paused' });
    } else return false;
    this.queue = this.queue.filter(key => key !== id);
    this.running.get(id)?.abort();
    return true;
  }

  pauseAll(kind) {
    let count = 0;
    for (const task of this.list(kind)) {
      if (this.control(kind, 'pause', task.taskId)) count++;
    }
    return count;
  }

  counts() {
    const tasks = this.list('download');
    return {
      active: tasks.filter(t => ACTIVE.has(t.status)).length,
      paused: tasks.filter(t => t.status === 'paused').length,
    };
  }

  drain() {
    while (this.running.size < this.limit) {
      // A quick resume must wait for the previous worker's close event.
      const index = this.queue.findIndex(id => !this.running.has(id));
      if (index < 0) return;
      const [id] = this.queue.splice(index, 1);
      const task = this.tasks.get(id);
      const controller = new AbortController();
      this.running.set(id, controller);
      this.update(task, { status: task.kind === 'download' ? 'downloading' : 'converting', attempt: task.attempt + 1 });
      this.execute(id, controller);
    }
  }

  async execute(id, controller) {
    const { signal } = controller;
    const current = () => !signal.aborted && this.running.get(id) === controller && this.tasks.get(id);
    const stage = status => {
      const task = current();
      if (task && ACTIVE.has(status) && task.status !== status) this.update(task, { status });
    };
    const report = value => {
      const task = current();
      if (!task || !Number.isFinite(value)) return;
      task.progress = Math.max(0, Math.min(99, value));
      const now = Date.now();
      if (now - (this.lastSaved.get(id) || 0) >= 2000) {
        this.persist(task);
        this.lastSaved.set(id, now);
      }
      this.progress(task);
    };
    try {
      let result;
      try {
        result = await this.run(current(), { signal, stage, report });
      } catch {
        result = { success: false, error: '任务执行异常' };
      }
      const task = current();
      if (task) {
        const { error, code, action, output } = result;
        this.update(task, result.success
          ? { status: 'completed', progress: 100, output }
          : { status: 'failed', error, code, action });
      }
    } finally {
      this.running.delete(id);
      this.drain();
    }
  }
}

module.exports = { Scheduler };
