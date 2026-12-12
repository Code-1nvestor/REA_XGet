'use strict';

const fs = require('fs');
const path = require('path');

const STAGE_PREFIX = '.xget-stage-';
const MAX_NAME_ATTEMPTS = 10000;
const LINK_UNSUPPORTED = new Set(['EPERM', 'EOPNOTSUPP', 'ENOTSUP', 'ENOSYS', 'EXDEV', 'EMLINK']);

// 预检统一按 Windows 规则保守比较。最终能否占用名字仍由文件系统决定。
function nameKey(name) {
  return name.normalize('NFC').toUpperCase();
}

function filenameError(name) {
  if (typeof name !== 'string' || !name || name === '.' || name === '..') return '目标文件名不能为空或为相对目录';
  if (name.length > 255) return '目标文件名超过 255 个字符';
  if (/[<>:"/\\|?*\u0000-\u001f]/.test(name)) return '目标文件名含有非法字符';
  if (/[ .]$/.test(name)) return '目标文件名不能以空格或句点结尾';
  if (/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³]) *(?:\.|$)/i.test(name)) {
    return '目标文件名是 Windows 保留名称';
  }
  return null;
}

function knownName(name) {
  const error = filenameError(name);
  if (error) throw new Error(error);
  return name;
}

function sameEntry(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

function fileIdentity(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile()) throw new Error('只允许操作普通文件');
  return stat;
}

function checkFile(file, expected) {
  const current = fileIdentity(file);
  if (!sameEntry(current, expected) || current.size !== expected.size || current.mtimeNs !== expected.mtimeNs) {
    throw new Error('文件已被修改或替换，请重新检查');
  }
  return current;
}

function removeOwned(file, expected) {
  checkFile(file, expected);
  fs.unlinkSync(file);
}

// 不支持硬链接时，直接用独占创建返回的句柄复制。不能在复制结束后仅凭名字
// 和大小认领目标，否则同大小的替换文件可能被当成本次产物。
function copyExclusive(source, target, expected) {
  const input = fs.openSync(source, 'r');
  let owned;
  try {
    if (!sameEntry(fs.fstatSync(input, { bigint: true }), expected)) throw new Error('复制前源文件已变化');
    const output = fs.openSync(target, 'wx', Number(expected.mode & 0o777n));
    try {
      owned = fs.fstatSync(output, { bigint: true });
      const buffer = Buffer.allocUnsafe(1024 * 1024);
      let remaining = expected.size;
      while (remaining > 0n) {
        const read = fs.readSync(input, buffer, 0, Math.min(Number(remaining), buffer.length), null);
        if (!read) throw new Error('复制期间源文件变短');
        remaining -= BigInt(read);
        let offset = 0;
        while (offset < read) {
          const written = fs.writeSync(output, buffer, offset, read - offset);
          if (!written) throw new Error('无法写入完整文件');
          offset += written;
        }
      }
      fs.futimesSync(output, Number(expected.atimeMs) / 1000, Number(expected.mtimeMs) / 1000);
      fs.fsyncSync(output);
    } finally {
      fs.closeSync(output);
    }
    const copy = fileIdentity(target);
    if (!sameEntry(copy, owned) || copy.size !== expected.size) throw new Error('复制后的目标文件已变化');
    checkFile(source, expected);
    return copy;
  } catch (error) {
    if (owned) {
      try {
        const current = fileIdentity(target);
        if (sameEntry(current, owned)) removeOwned(target, current);
      } catch { /* 目标已被移走或占用，不能再按名字清理。 */ }
    }
    throw error;
  } finally {
    fs.closeSync(input);
  }
}

// link 和 wx 都在创建时拒绝已有目标，包括预检后刚被别人占用的名字。
function createExclusive(source, target, expected) {
  checkFile(source, expected);
  try {
    fs.linkSync(source, target);
  } catch (error) {
    if (!LINK_UNSUPPORTED.has(error.code)) throw error;
    return copyExclusive(source, target, expected);
  }
  return checkFile(target, expected);
}

function rollback(published) {
  const retained = [];
  for (const { file, identity } of published.reverse()) {
    try { removeOwned(file, identity); }
    catch (error) { if (error.code !== 'ENOENT') retained.push(path.basename(file)); }
  }
  if (retained.length) throw new Error('部分文件已变化或被占用，已保留，请检查：' + retained.join('、'));
}

function suffixedName(name, groupBase, index) {
  if (!index) return name;
  const stem = groupBase && name.startsWith(groupBase + '.') ? groupBase : path.parse(name).name;
  return stem + ' (' + index + ')' + name.slice(stem.length);
}

function createOutputStage(targetDirectory) {
  fs.mkdirSync(targetDirectory, { recursive: true });
  const finalDirectory = fs.realpathSync.native(targetDirectory);
  const directory = fs.mkdtempSync(path.join(finalDirectory, STAGE_PREFIX));
  const identity = fs.lstatSync(directory, { bigint: true });
  let closed = false;

  function checkDirectory() {
    const current = fs.lstatSync(directory, { bigint: true });
    if (!current.isDirectory() || !sameEntry(current, identity) || fs.realpathSync.native(directory) !== directory) {
      throw new Error('输出临时目录已变化');
    }
  }

  function inspect(file, expected) {
    if (closed) throw new Error('输出临时目录已关闭');
    checkDirectory();
    if (typeof file !== 'string' || !path.isAbsolute(file) || path.dirname(file) !== directory || file !== path.resolve(file)) {
      throw new Error('临时输出文件必须直接位于临时目录内');
    }
    knownName(path.basename(file));
    const stat = expected ? checkFile(file, expected) : fileIdentity(file);
    if (stat.size <= 0n || stat.nlink !== 1n) throw new Error('临时输出文件无效或已被其他文件引用');
    return stat;
  }

  function publish(files, { groupBase, protectedPaths = [], identities } = {}) {
    if (closed) throw new Error('输出临时目录已关闭');
    checkDirectory();
    if (identities && (identities.length !== files.length || files.some((_, i) => !identities[i]))) {
      throw new Error('临时输出文件清单无效');
    }
    const sources = files.map((file, index) => {
      const stat = inspect(file, identities?.[index]);
      return { file, name: path.basename(file), stat };
    });
    if (!sources.length || new Set(sources.map(source => nameKey(source.name))).size !== sources.length) {
      throw new Error('临时输出文件清单无效');
    }

    // 即使输入被外部移走，本次转换也不会复用原路径。
    const protectedNames = protectedPaths.filter(file =>
      nameKey(fs.realpathSync.native(path.dirname(path.resolve(file)))) === nameKey(finalDirectory)
    ).map(file => nameKey(path.basename(file)));
    const occupied = new Set([...protectedNames, ...fs.readdirSync(finalDirectory).map(nameKey)]);
    for (let index = 0; index < MAX_NAME_ATTEMPTS; index++) {
      const names = sources.map(source => knownName(suffixedName(source.name, groupBase, index)));
      if (names.some(name => occupied.has(nameKey(name)))) continue;
      const published = [];
      try {
        for (let i = 0; i < sources.length; i++) {
          const file = path.join(finalDirectory, names[i]);
          const identity = createExclusive(sources[i].file, file, sources[i].stat);
          published.push({ file, identity });
        }
        for (let i = 0; i < sources.length; i++) {
          checkFile(sources[i].file, sources[i].stat);
          checkFile(published[i].file, published[i].identity);
        }
        return published.map(item => item.file);
      } catch (error) {
        rollback(published);
        if (error.code !== 'EEXIST') throw error;
      }
    }
    throw new Error('无法为输出文件分配唯一名称');
  }

  function cleanup() {
    if (closed) return;
    closed = true;
    try { checkDirectory(); }
    catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    if (path.dirname(directory) !== finalDirectory || !path.basename(directory).startsWith(STAGE_PREFIX)) {
      throw new Error('拒绝清理未知输出目录');
    }
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
  }

  return { directory, stagePathFor: name => path.join(directory, knownName(name)), inspect, publish, cleanup };
}

module.exports = {
  STAGE_PREFIX, createOutputStage, filenameError, nameKey,
  fileIdentity, checkFile, createExclusive, removeOwned,
};
