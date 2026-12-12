const { DatabaseSync } = require('node:sqlite');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const INTERRUPTED = new Set(['waiting', 'downloading', 'merging', 'checking', 'converting']);
const OPTIONS = {
  download: ['url', 'format', 'audioOnly', 'subtitleMode', 'subtitleLang', 'embedThumbnail',
    'playlistIndex', 'downloadDir', 'title', 'thumb', 'duration'],
  converter: ['jobId', 'input', 'outputDir', 'format', 'subtitle', 'subtitleMode', 'hwaccel'],
};

// Only the parameters needed to reconstruct a job belong in the database.
// Cookies, account settings, subprocess handles and raw logs stay out.
function snapshot(task) {
  const { taskId, kind, status, attempt, revision, progress, options } = task;
  if (typeof taskId !== 'string' || !UUID.test(taskId) || !Object.hasOwn(OPTIONS, kind) ||
      (!INTERRUPTED.has(status) && !['paused', 'failed', 'completed'].includes(status)) ||
      !Number.isSafeInteger(attempt) || attempt < 0 || !Number.isSafeInteger(revision) || revision < 0 ||
      !Number.isFinite(progress) || progress < 0 || progress > 100 ||
      !options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('无效任务记录');
  }

  const result = { taskId, kind, status, attempt, revision, progress, options: {} };
  for (const field of ['output', 'error', 'code', 'action']) {
    if (task[field] != null && typeof task[field] !== 'string') throw new Error('无效任务结果');
    if (task[field] !== undefined) result[field] = task[field];
  }
  for (const key of OPTIONS[kind]) {
    const value = options[key];
    if (value != null && !['string', 'number', 'boolean'].includes(typeof value)) throw new Error('无效任务参数');
    if (value !== undefined) result.options[key] = value;
  }
  const required = kind === 'download' ? ['url', 'downloadDir'] : ['jobId', 'input', 'format'];
  if (required.some(key => typeof options[key] !== 'string' || !options[key])) throw new Error('任务参数缺失');
  return result;
}

class TaskStore {
  constructor(filePath, codec = null) {
    this.codec = codec;
    this.skipped = 0;
    this.db = new DatabaseSync(filePath, { timeout: 2000 });
    const db = this.db;
    try {
      db.exec('PRAGMA trusted_schema = OFF');
      const { user_version: version } = db.prepare('PRAGMA user_version').get();
      const encoding = codec ? 'safeStorage' : 'json';
      if (version === 0 && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
        db.exec(`
          BEGIN IMMEDIATE;
          CREATE TABLE metadata (encoding TEXT NOT NULL) STRICT;
          CREATE TABLE tasks (id TEXT PRIMARY KEY, payload BLOB NOT NULL) STRICT;
          PRAGMA user_version = 1;
        `);
        db.prepare('INSERT INTO metadata VALUES (?)').run(encoding);
        db.exec('COMMIT');
      } else if (version !== 1 || db.prepare('SELECT encoding FROM metadata').get()?.encoding !== encoding) {
        throw new Error('任务数据库版本或加密模式不兼容');
      }
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL');
      this.upsert = db.prepare(`
        INSERT INTO tasks (id, payload) VALUES (?, ?)
        ON CONFLICT(id) DO UPDATE SET payload = excluded.payload
      `);
      this.delete = db.prepare('DELETE FROM tasks WHERE id = ?');
    } catch (error) {
      this.close();
      throw error;
    }
  }

  save(task) {
    const json = JSON.stringify(snapshot(task));
    const payload = this.codec ? this.codec.encryptString(json) : Buffer.from(json);
    this.upsert.run(task.taskId, payload);
  }

  remove(taskId) {
    this.delete.run(taskId);
  }

  load() {
    const tasks = [];
    this.skipped = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const { id, payload } of this.db.prepare('SELECT id, payload FROM tasks ORDER BY rowid').all()) {
        let task;
        try {
          const bytes = Buffer.from(payload);
          const json = this.codec ? this.codec.decryptString(bytes) : bytes.toString('utf8');
          task = snapshot(JSON.parse(json));
          if (task.taskId !== id) throw new Error('任务编号不匹配');
        } catch {
          // Keep unreadable rows intact for recovery, never log their contents.
          this.skipped++;
          continue;
        }
        if (INTERRUPTED.has(task.status)) {
          task.status = 'paused';
          task.revision++;
          this.save(task);
        }
        tasks.push(task);
      }
      this.db.exec('COMMIT');
      return tasks;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close() {
    if (this.db.isOpen) this.db.close();
  }
}

module.exports = { TaskStore };
