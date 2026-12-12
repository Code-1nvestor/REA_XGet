/**
 * XGet Clone - 辅助工具模块（主进程）
 * 批量重命名 / 系统清理 / 诊断 / 运行日志
 */
const fs = require('fs');
const path = require('path');
const { createHash, randomUUID } = require('crypto');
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
    return { success: true, files, occupied: entries.map(e => e.name) };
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

// 即使当前系统区分大小写，也按 Windows 文件名规则保守检查。
function nameKey(name) {
  return name.normalize('NFC').toUpperCase();
}

function invalidFilename(name) {
  return !name || name.length > 255 || /[\x00-\x1f<>:"/\\|?*]|[. ]$/.test(name) ||
    /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³]) *(?:\.|$)/i.test(name);
}

function fileIdentity(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile()) throw new Error('源文件已变更');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(':');
}

function planRename(dir, op) {
  const list = listFiles(dir);
  if (!list.success) return list;
  const occupied = new Set(list.occupied.map(nameKey)); // 包括目录和符号链接
  const targets = new Map();
  const changes = [];
  try {
    if (op.indexWidth !== undefined && (!Number.isInteger(op.indexWidth) || op.indexWidth < 1 || op.indexWidth > 255)) {
      throw new Error('数字索引宽度无效');
    }
    const files = list.files.map(({ name }, i) => {
      const target = computeNewName(name, op, i + 1);
      const row = { old: name, new: target, changed: target !== name };
      if (!row.changed) return row;
      const key = nameKey(target);
      if (invalidFilename(target)) row.error = '目标文件名无效';
      else if (occupied.has(key)) row.error = '目标已存在';
      else if (targets.has(key)) row.error = targets.get(key).error = '批次内目标重名';
      else targets.set(key, row);
      const source = path.join(dir, name);
      changes.push({ source, dest: path.join(dir, target), id: fileIdentity(source) });
      return row;
    });
    const previewId = createHash('sha256').update(JSON.stringify(changes)).digest('hex');
    return { success: true, files, changes, previewId };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

function previewRename(dir, op) {
  const { changes, ...preview } = planRename(dir, op);
  return preview;
}

function verifyLink({ source, dest, id }) {
  if (fileIdentity(source) !== id || fileIdentity(dest) !== id) {
    throw new Error('文件已变更，请检查目录');
  }
}

function applyRename(dir, op) {
  const plan = planRename(dir, op);
  const errors = [];
  let renamed = 0;
  const failed = error => ({ success: false, renamed, errors, error });
  if (!plan.success) return failed(plan.error);
  for (const row of plan.files) {
    if (row.error) errors.push(row.old + ' → ' + row.new + '（' + row.error + '）');
  }
  if (errors.length) return failed('整批未执行，' + errors[0]);
  if (op.previewId !== undefined && op.previewId !== plan.previewId) {
    return failed('文件或规则已变化，请重新预览');
  }

  // 先独占创建全部新名字，再删除旧名字。文件系统不支持硬链接时安全失败，
  // 不退回到会替换已有目标的 renameSync。
  const linked = [];
  try {
    for (const change of plan.changes) {
      fs.linkSync(change.source, change.dest);
      linked.push(change);
      verifyLink(change);
    }
  } catch (e) {
    for (const change of linked) {
      try {
        verifyLink(change);
        fs.unlinkSync(change.dest);
      } catch {
        errors.push('请检查新旧文件名：' + path.basename(change.dest));
      }
    }
    return failed('无法安全创建新名称，未删除原文件。' + (errors[0] || e.message));
  }

  for (const change of linked) {
    try {
      verifyLink(change);
      fs.unlinkSync(change.source);
      renamed++;
    } catch (e) {
      errors.push(path.basename(change.source) + '：' + e.message);
    }
  }
  if (errors.length) return failed('已改名 ' + renamed + ' 个文件，部分新旧名称可能同时存在。' + errors[0]);
  return { success: true, renamed, errors };
}

// ================= 系统清理 =================

function realDirectory(dir) {
  try {
    return path.isAbsolute(dir) && fs.lstatSync(dir).isDirectory() &&
      path.relative(fs.realpathSync(dir), dir) === '';
  } catch {
    return false;
  }
}

function abandonedJob(dir) {
  if (!/^xget-ytdlp-[A-Za-z0-9]{6}$/.test(path.basename(dir)) || !realDirectory(dir)) return false;
  const marker = path.join(dir, '.xget-owner.json');
  try {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    const stat = fs.lstatSync(marker);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512 ||
        stat.mtimeMs >= cutoff || fs.lstatSync(dir).mtimeMs >= cutoff) return false;
    const owner = JSON.parse(fs.readFileSync(marker, 'utf8'));
    if (owner.name !== path.basename(dir) || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false;
    // 信号 0 只查询进程。进程存在、权限不足或状态不明时一律保留。
    try { process.kill(owner.pid, 0); } catch (error) { return error.code === 'ESRCH'; }
  } catch { /* 未标记或无法核实来源 */ }
  return false;
}

// 扫描和执行使用同一过滤规则。逐项检查真实目录，不递归删除未知树或跟随链接。
function visitContents(dir, remove, jobsOnly = false) {
  if (!realDirectory(dir)) return 0;
  let bytes = 0;
  const names = fs.readdirSync(dir);
  for (const name of names) {
    if (/^\.xget-(download|convert)-/.test(name)) continue;
    const full = path.join(dir, name);
    if (jobsOnly && !abandonedJob(full)) continue;
    try {
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) {
        bytes += visitContents(full, remove);
        if (remove && realDirectory(full)) fs.rmdirSync(full);
      } else if (stat.isFile() && stat.nlink === 1 && !jobsOnly) {
        if (remove) {
          if (!realDirectory(dir)) continue;
          fs.unlinkSync(full);
        }
        bytes += stat.size;
      }
    } catch { /* 被占用、无法访问或含保留项，跳过 */ }
  }
  return bytes;
}

function applicationDirs(cacheDir) {
  if (typeof cacheDir !== 'string' || !path.isAbsolute(cacheDir) || path.basename(cacheDir) !== 'cache') {
    throw new Error('应用缓存目录无效');
  }
  return { cache: cacheDir, temp: path.join(path.dirname(cacheDir), 'temp') };
}

function scanClean(cacheDir) {
  try {
    const { cache, temp } = applicationDirs(cacheDir);
    return {
      success: true,
      categories: [
        { id: 'temp', label: 'XGet 遗留临时文件（超过 24 小时）', size: visitContents(temp, false, true), path: temp },
        { id: 'cache', label: 'XGet 缓存', size: visitContents(cache, false), path: cache },
        { id: 'recycle', label: '系统回收站', size: 0, path: '系统回收站' },
      ],
    };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

function runClean(categories, cacheDir) {
  let freed = 0;
  const details = [];
  try {
    const dirs = applicationDirs(cacheDir);
    if (!Array.isArray(categories) || categories.some(id => !['temp', 'cache', 'recycle'].includes(id))) {
      throw new Error('无效的清理项目');
    }
    for (const id of new Set(categories)) {
      if (id === 'recycle') {
        const root = process.env.SystemRoot;
        if (process.platform !== 'win32' || !root || !/^[A-Za-z]:\\/.test(root)) {
          throw new Error('无法定位 Windows 系统目录');
        }
        const shell = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        execFileSync(shell, [
          '-NoProfile', '-NonInteractive', '-Command', 'Clear-RecycleBin -Force -ErrorAction Stop',
        ], { timeout: 30000, windowsHide: true, stdio: 'ignore' });
        details.push('回收站已清空');
      } else {
        if (id === 'temp' && !fs.lstatSync(dirs.temp, { throwIfNoEntry: false })) {
          details.push('XGet 遗留临时文件 0 B');
          continue;
        }
        if (!realDirectory(dirs[id])) throw new Error('应用目录不存在或含链接，已拒绝清理');
        const bytes = visitContents(dirs[id], true, id === 'temp');
        freed += bytes;
        details.push((id === 'temp' ? 'XGet 遗留临时文件 ' : 'XGet 缓存 ') + formatBytes(bytes));
      }
    }
    return { success: true, freed, details };
  } catch (e) {
    return { success: false, freed, details, error: e.message };
  }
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

  // 仅探测主进程指定的真实工具文件，不把布尔值或目录作为可执行程序。
  const installed = new Set();
  for (const [key, label] of [['ytDlp', 'yt-dlp'], ['node', 'node'], ['ffmpeg', 'ffmpeg'], ['ffprobe', 'ffprobe']]) {
    const file = tools[key];
    try {
      if (typeof file === 'string' && path.isAbsolute(file) && fs.lstatSync(file).isFile()) installed.add(key);
    } catch { /* 缺少工具 */ }
    check(label + ' 组件', installed.has(key), installed.has(key) ? '已安装' : '未找到 ' + label + '.exe');
  }

  // 每次仅创建并清理自己的探测文件，保留目录中原有文件。
  try {
    const testFile = path.join(config.downloadDir, '.xget-write-' + randomUUID());
    fs.writeFileSync(testFile, 'test', { flag: 'wx', mode: 0o600 });
    fs.unlinkSync(testFile);
    check('下载目录', true, config.downloadDir + '（可写）');
  } catch (e) {
    check('下载目录', false, config.downloadDir + '（不可写: ' + e.message + '）');
  }

  check('缓存目录', realDirectory(config.cacheDir), config.cacheDir || '（未设置）');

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
    if (installed.has('ytDlp')) {
      const out = execFileSync(tools.ytDlp, ['--ignore-config', '--no-plugin-dirs', '--version'], {
        timeout: 15000, encoding: 'utf-8', windowsHide: true, maxBuffer: 4096,
      });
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
