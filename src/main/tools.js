/**
 * XGet Clone - 辅助工具模块（主进程）
 * 批量重命名 / 系统清理 / 诊断 / 运行日志
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// ---------- 运行日志缓冲 ----------
const LOG_LIMIT = 500;
const logs = [];

function log(level, message) {
  const entry = {
    time: new Date().toLocaleString('zh-CN', { hour12: false }),
    level, // info | warn | error
    message: String(message),
  };
  logs.push(entry);
  if (logs.length > LOG_LIMIT) logs.shift();
  // 同步到控制台
  if (level === 'error') console.error('[app]', message);
  else if (level === 'warn') console.warn('[app]', message);
  else console.log('[app]', message);
}

function getLogs() {
  return logs;
}

function clearLogs() {
  logs.length = 0;
}

// ================= 批量重命名 =================

/**
 * 列出目录下的文件（仅文件，非递归）
 */
function listFiles(dir) {
  if (!dir || !fs.existsSync(dir)) {
    return { success: false, error: '目录不存在' };
  }
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const files = entries
      .filter((e) => e.isFile())
      .map((e) => ({ name: e.name }))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh'));
    return { success: true, files };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

/**
 * 根据操作类型计算新文件名（不改动磁盘）
 * @param {string} name 原文件名（含扩展名）
 * @param {object} op { type, value, indexWidth }
 * @param {number} index 文件在排序后的序号（从1开始）
 */
function computeNewName(name, op, index) {
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);

  switch (op.type) {
    case 'add_head':
      return op.value + name;
    case 'add_tail':
      return base + op.value + ext;
    case 'remove_head':
      return base.startsWith(op.value) ? base.slice(op.value.length) + ext : name;
    case 'remove_tail':
      return base.endsWith(op.value) ? base.slice(0, base.length - op.value.length) + ext : name;
    case 'replace': {
      if (!op.value) return name;
      const newBase = base.split(op.value).join(op.replace || '');
      return newBase + ext;
    }
    case 'index_add': {
      const width = op.indexWidth || 2;
      const num = String(index).padStart(width, '0');
      return num + '_' + name;
    }
    case 'index_remove': {
      // 移除开头的数字索引（形如 001_ 或 001. 或 001-）
      return name.replace(/^\d+[_\.\-]/, '');
    }
    default:
      return name;
  }
}

function renameKey(name) {
  return String(name).toLocaleLowerCase();
}

function validateRenameName(name) {
  if (typeof name !== 'string' || !name || name === '.' || name === '..') {
    return '目标文件名不能为空';
  }
  if (path.basename(name) !== name || /[<>:"/\\|?*\u0000-\u001f]/.test(name)) {
    return '目标文件名含有非法字符';
  }
  if (/[ .]$/.test(name)) return '目标文件名不能以空格或句点结尾';
  const stem = path.parse(name).name.toLocaleUpperCase();
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(stem)) {
    return '目标文件名是 Windows 保留名称';
  }
  return null;
}

function normalizedPath(filePath) {
  return path.resolve(filePath).toLocaleLowerCase();
}

function isRealDirectory(directory) {
  try {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    return normalizedPath(fs.realpathSync.native(directory)) === normalizedPath(directory);
  } catch (error) {
    return false;
  }
}

function directoryEntries(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    return null;
  }
}

function removeIfSameFile(file, identity) {
  try {
    const current = fs.lstatSync(file);
    if (current.isFile() && current.dev === identity.dev && current.ino === identity.ino
      && current.size === identity.size && current.mtimeMs === identity.mtimeMs) {
      fs.unlinkSync(file);
    }
  } catch (error) { /* Preserve anything that no longer has the expected identity. */ }
}

function moveExclusively(source, destination) {
  try {
    fs.linkSync(source, destination);
    const published = fs.lstatSync(destination);
    try {
      fs.unlinkSync(source);
    } catch (error) {
      removeIfSameFile(destination, published);
      throw error;
    }
  } catch (error) {
    if (!['EPERM', 'EOPNOTSUPP', 'EXDEV'].includes(error.code)) throw error;
    fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
    const published = fs.lstatSync(destination);
    try {
      fs.unlinkSync(source);
    } catch (unlinkError) {
      removeIfSameFile(destination, published);
      throw unlinkError;
    }
  }
}

/**
 * 预览重命名结果
 */
function previewRename(dir, op) {
  const list = listFiles(dir);
  if (!list.success) return list;

  const entries = directoryEntries(dir);
  if (!entries) return { success: false, error: '无法读取目录内容' };
  const existingNames = new Map(entries.map((entry) => [renameKey(entry.name), entry.name]));
  const result = list.files.map((f, i) => {
    const newName = computeNewName(f.name, op, i + 1);
    return { old: f.name, new: newName, changed: newName !== f.name, error: validateRenameName(newName) };
  });
  const destinations = new Map();
  for (const file of result) {
    if (!file.changed) continue;
    const key = renameKey(file.new);
    const rows = destinations.get(key) || [];
    rows.push(file);
    destinations.set(key, rows);
  }
  for (const file of result) {
    if (!file.changed) continue;
    const errors = file.error ? [file.error] : [];
    const key = renameKey(file.new);
    const existing = existingNames.get(key);
    if (existing && key !== renameKey(file.old)) errors.push('目标名称已存在');
    if ((destinations.get(key) || []).length > 1) errors.push('批次内目标名称重复');
    file.error = errors.length ? errors.join('；') : null;
  }
  return { success: true, files: result };
}

/**
 * 执行重命名
 */
function applyRename(dir, op, approvedFiles = null) {
  const preview = previewRename(dir, op);
  if (!preview.success) return preview;

  if (approvedFiles) {
    const approved = approvedFiles.map((file) => ({ old: file.old, new: file.new, changed: file.changed }));
    const current = preview.files.map((file) => ({ old: file.old, new: file.new, changed: file.changed }));
    if (JSON.stringify(approved) !== JSON.stringify(current)) {
      return { success: false, error: '目录或改名参数已变化，请重新预览', files: preview.files };
    }
  }

  const errors = [];
  let renamed = 0;
  const changedFiles = preview.files.filter((f) => f.changed);

  const blocked = new Set();
  const addError = (file, message) => {
    if (blocked.has(file.old)) return;
    blocked.add(file.old);
    errors.push(`${file.old} -> ${file.new}${message}`);
  };

  // Preview already performed the linear collision scan. Keep every affected
  // row blocked before touching disk.
  for (const file of changedFiles) {
    if (file.error) addError(file, `（${file.error}）`);
  }

  for (const f of changedFiles) {
    if (f.new === f.old) continue;
    if (blocked.has(f.old)) continue;
    const source = path.join(dir, f.old);
    const destination = path.join(dir, f.new);
    try {
      if (!fs.existsSync(source) || !fs.statSync(source).isFile()) {
        addError(f, '（源文件已不存在，跳过）');
        continue;
      }
      // Same-directory hard-link publication is exclusive and therefore cannot
      // replace a file that appeared after the preview. If removing the source
      // fails, remove only the destination created by this attempt.
      moveExclusively(source, destination);
      renamed++;
    } catch (e) {
      addError(f, ` 失败: ${e.message}`);
    }
  }

  return { success: true, renamed, errors };
}

// ================= 系统清理 =================

/**
 * 计算目录大小（递归）
 */
function dirSize(dir) {
  if (!isRealDirectory(dir)) return 0;
  let total = 0;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      try {
        if (e.isDirectory() && isRealDirectory(full)) total += dirSize(full);
        else if (e.isFile()) total += fs.statSync(full).size;
      } catch (err) { /* 忽略访问失败 */ }
    }
  } catch (err) { /* 目录不存在 */ }
  return total;
}

/**
 * 删除目录内容（保留目录本身）
 * @returns {number} 释放的字节数
 */
function clearDirContents(dir) {
  let freed = 0;
  let failed = 0;
  if (!isRealDirectory(dir)) return { freed: 0, failed: 1 };
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      const full = path.join(dir, e.name);
      try {
        if (e.isSymbolicLink()) continue;
        const size = e.isDirectory() ? dirSize(full) : e.isFile() ? fs.statSync(full).size : 0;
        if (e.isDirectory() && isRealDirectory(full)) {
          fs.rmSync(full, { recursive: true, force: true });
          freed += size;
        } else if (e.isFile()) {
          fs.unlinkSync(full);
          freed += size;
        }
      } catch (err) {
        failed += 1;
      }
    }
  } catch (err) {
    failed += 1;
  }
  return { freed, failed };
}

function isAppCacheDirectory(cacheDir) {
  if (!cacheDir) return false;
  const resolved = path.resolve(cacheDir);
  const parent = path.dirname(resolved);
  return path.basename(resolved).toLocaleLowerCase() === 'cache'
    && path.basename(parent).toLocaleLowerCase() === 'xgetclone'
    && isRealDirectory(parent)
    && isRealDirectory(resolved);
}

/**
 * 扫描各类目可清理空间
 */
function scanClean(cacheDir) {
  if (!isAppCacheDirectory(cacheDir)) {
    return { success: false, error: '仅允许清理 XGet Clone 自有缓存目录' };
  }
  return {
    success: true,
    categories: [
      {
        id: 'cache',
        label: 'XGet 缓存',
        size: dirSize(cacheDir),
        path: cacheDir,
      },
    ],
  };
}

/**
 * 清理指定类目
 */
function runClean(categories, cacheDir) {
  let freed = 0;
  const details = [];

  if (!isAppCacheDirectory(cacheDir)) {
    return { success: false, freed: 0, details: [], error: '仅允许清理 XGet Clone 自有缓存目录' };
  }

  for (const id of categories) {
    if (id === 'cache') {
      const result = clearDirContents(cacheDir);
      freed += result.freed;
      details.push(`XGet 缓存: ${formatBytes(result.freed)}`);
      if (result.failed) details.push(`未能删除 ${result.failed} 个项目`);
    }
  }

  return { success: true, freed, details };
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024 * 1024) return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  if (bytes >= 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(0) + ' KB';
  return bytes + ' B';
}

// ================= 诊断 =================

function runDiagnose({ tools, config }) {
  const report = [];
  const issues = [];

  function check(name, ok, detail) {
    report.push({ name, ok, detail });
    if (!ok) issues.push(name);
  }

  function toolPath(value) {
    return typeof value === 'string' ? value : '';
  }

  function toolAvailable(value) {
    return typeof value === 'string' ? fs.existsSync(value) : value === true;
  }

  // 1. 工具链检测
  check('yt-dlp 组件', toolAvailable(tools.ytDlp), toolAvailable(tools.ytDlp) ? '已安装' : '未找到 yt-dlp.exe');
  check('ffmpeg 组件', toolAvailable(tools.ffmpeg), toolAvailable(tools.ffmpeg) ? '已安装' : '未找到 ffmpeg.exe');
  check('ffprobe 组件', toolAvailable(tools.ffprobe), toolAvailable(tools.ffprobe) ? '已安装' : '未找到 ffprobe.exe');

  // 2. 下载目录可写
  try {
    const testFile = path.join(config.downloadDir, `.xget-write-test-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    let fd;
    let probeIdentity;
    let cleanupError;
    try {
      fd = fs.openSync(testFile, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      probeIdentity = fs.fstatSync(fd);
      fs.writeSync(fd, 'test');
      check('下载目录', true, config.downloadDir + '（可写）');
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      if (probeIdentity) {
        try {
          const current = fs.statSync(testFile);
          if (current.dev === probeIdentity.dev && current.ino === probeIdentity.ino) fs.unlinkSync(testFile);
        } catch (error) {
          cleanupError = error;
        }
      }
    }
    if (cleanupError) check('下载目录临时文件清理', false, cleanupError.message);
  } catch (e) {
    check('下载目录', false, config.downloadDir + '（不可写: ' + e.message + '）');
  }

  // 3. 缓存目录
  check('缓存目录', true, config.cacheDir || '（未设置）');

  // 4. 代理
  check('代理设置', true, config.proxy?.enabled
    ? `已启用 ${config.proxy.type}://${config.proxy.server}:${config.proxy.port}`
    : '未启用（默认自动读取系统代理）');

  // 5. Cookie
  check('浏览器 Cookie', true, config.useCookies && !config.privacyMode
    ? `已启用（${config.cookieBrowser}）`
    : (config.privacyMode ? '隐私模式已开启（不读取）' : '未启用'));

  // 6. yt-dlp 版本（可选，超时短）
  try {
    const ytDlpPath = toolPath(tools.ytDlp);
    if (ytDlpPath && fs.existsSync(ytDlpPath)) {
      const out = execFileSync(ytDlpPath, ['--version'], { timeout: 15000, encoding: 'utf-8' });
      check('yt-dlp 版本', true, out.trim());
    }
  } catch (e) {
    check('yt-dlp 版本', false, '无法获取版本');
  }

  return { success: true, report, issueCount: issues.length };
}

module.exports = {
  log, getLogs, clearLogs,
  listFiles, previewRename, applyRename,
  scanClean, runClean, formatBytes,
  runDiagnose,
};
