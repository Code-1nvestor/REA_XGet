'use strict';

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const {
  filenameError, nameKey, fileIdentity, checkFile, createExclusive, removeOwned,
} = require('./safe-output');

function listFiles(dir) {
  try {
    if (!dir || !path.isAbsolute(dir) || !fs.lstatSync(dir).isDirectory()) {
      return { success: false, error: '请选择实际文件夹，不能使用目录链接' };
    }
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const files = entries.filter(entry => entry.isFile())
      .map(entry => ({ name: entry.name }))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh'));
    return { success: true, files, occupied: entries.map(entry => entry.name) };
  } catch (error) {
    return { success: false, error: '无法读取目录：' + error.message };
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

function planRename(dir, op) {
  const list = listFiles(dir);
  if (!list.success) return list;
  if (!op || (op.indexWidth !== undefined && (!Number.isInteger(op.indexWidth) || op.indexWidth < 1 || op.indexWidth > 255))) {
    return { success: false, error: '改名参数或编号宽度无效' };
  }
  // 同一份目录清单包含未参与改名的目录和链接，它们同样占用目标名称。
  const occupied = new Set(list.occupied.map(nameKey));
  const counts = new Map();
  const changes = [];
  try {
    const files = list.files.map(({ name }, i) => {
      const target = computeNewName(name, op, i + 1);
      const source = path.join(dir, name);
      const stat = fileIdentity(source);
      // 只把可序列化的快照传给界面。执行时的路径和文件身份始终从磁盘重建。
      const identity = [stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
      const row = { old: name, new: target, changed: target !== name, identity, error: null };
      if (!row.changed) return row;
      const key = nameKey(target);
      counts.set(key, (counts.get(key) || 0) + 1);
      changes.push({ row, source, stat, key });
      return row;
    });
    for (const change of changes) {
      const { row, key } = change;
      const errors = [filenameError(row.new)];
      if (occupied.has(key)) {
        errors.push(key === nameKey(row.old) ? '仅改变大小写或等价字符，目标名称仍被原文件占用' : '目标名称已存在');
      }
      if (counts.get(key) > 1) errors.push('批次内目标名称重复');
      row.error = errors.filter(Boolean).join('；') || null;
      if (!row.error) change.target = path.join(dir, row.new);
    }
    return { success: true, files, changes };
  } catch (error) {
    return { success: false, error: '无法核对文件，请重新预览：' + error.message };
  }
}

function previewRename(dir, op) {
  const { changes, ...preview } = planRename(dir, op);
  return preview;
}

function matchesPreview(approved, current) {
  return Array.isArray(approved) && approved.length === current.length && current.every((row, i) =>
    ['old', 'new', 'changed', 'identity', 'error'].every(field => approved[i]?.[field] === row[field])
  );
}

function undoRename(created) {
  const retained = [];
  for (const item of created.reverse()) {
    const { source, target, destStat, stat, row } = item;
    try {
      // 只从自己的恢复目录还原。原名一旦被抢占，保留恢复文件和新名。
      if (item.held) {
        const restored = createExclusive(item.held, source, stat);
        checkFile(source, restored);
        removeOwned(item.held, stat);
        item.held = null;
      } else {
        checkFile(source, stat);
      }
      try { removeOwned(target, destStat); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    } catch {
      const location = item.held ? '。保留位置：' + item.held : '';
      retained.push(row.old + ' → ' + row.new + '：文件已变化或被占用，请手动核对' + location);
    }
  }
  return retained;
}

function applyRename(dir, op, approvedFiles = null) {
  const plan = planRename(dir, op);
  if (!plan.success) return { ...plan, renamed: 0 };
  const { files, changes } = plan;
  const errors = files.filter(row => row.error).map(row => row.old + ' → ' + row.new + '（' + row.error + '）');
  if (errors.length) {
    return { success: false, renamed: 0, errors, error: '发现冲突或无效文件名，整批未执行' };
  }
  if (approvedFiles !== null && !matchesPreview(approvedFiles, files)) {
    return { success: false, renamed: 0, error: '目录、文件或改名参数已变化，请重新预览' };
  }

  if (!changes.length) return { success: true, renamed: 0, errors: [] };
  // 新名全部占用成功后，旧文件先移到本批新建的空目录。即使外部程序移走
  // 新名或替换旧名，也能在最终清理前查出变化，保留被移入的实际文件。
  const created = [];
  let recovery;
  try {
    for (const item of changes) {
      item.destStat = createExclusive(item.source, item.target, item.stat);
      created.push(item);
    }
    recovery = fs.mkdtempSync(path.join(dir, '.xget-rename-'));
    for (const item of created) {
      checkFile(item.source, item.stat);
      checkFile(item.target, item.destStat);
      // 普通移动仅用于本批私有目录中的随机新路径。公共名称一律独占创建。
      const held = path.join(recovery, randomUUID() + '-' + item.row.old.slice(-180));
      fs.renameSync(item.source, held);
      item.held = held;
      checkFile(held, item.stat);
    }
    for (const item of created) {
      checkFile(item.held, item.stat);
      checkFile(item.target, item.destStat);
    }
  } catch (error) {
    const retained = undoRename(created);
    if (recovery) {
      try { fs.rmdirSync(recovery); } catch { retained.push('请检查恢复目录：' + recovery); }
    }
    const detail = error.code === 'EEXIST' ? '执行时目标名称已被占用' : error.message;
    return {
      success: false, renamed: created.filter(item => item.held).length,
      error: retained.length ? '改名已停止，部分文件需要手动核对' : '改名已停止，本批原名已保留或恢复',
      errors: [detail, ...retained],
    };
  }

  // 已经提交的批次不再撤销。仅清理核对过的文件，绝不递归删除恢复目录。
  for (const item of created) {
    try {
      checkFile(item.target, item.destStat);
      removeOwned(item.held, item.stat);
    } catch {
      errors.push(item.row.old + '：请核对保留文件 ' + item.held);
    }
  }
  try { fs.rmdirSync(recovery); } catch { errors.push('请检查恢复目录：' + recovery); }
  if (errors.length) return { success: false, renamed: created.length, error: '新名已创建，恢复目录需要手动核对', errors };
  return { success: true, renamed: created.length, errors: [] };
}

module.exports = { listFiles, previewRename, applyRename };
