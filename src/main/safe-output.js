'use strict';

const fs = require('fs');
const path = require('path');

const STAGE_PREFIX = '.xget-stage-';
const MAX_NAME_ATTEMPTS = 10000;
const LINK_UNSUPPORTED = new Set(['EPERM', 'EOPNOTSUPP', 'ENOTSUP', 'ENOSYS', 'EXDEV']);

function knownName(name) {
  if (typeof name !== 'string' || name !== path.basename(name) || /^\.{0,2}$/.test(name) || /[/\\:\u0000]/.test(name)) {
    throw new Error('输出文件名无效');
  }
  return name;
}

function sameEntry(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

function rollback(published) {
  for (const { file, identity } of published.reverse()) {
    try {
      const stat = fs.lstatSync(file);
      if (stat.isFile() && sameEntry(stat, identity) && stat.size === identity.size && stat.mtimeMs === identity.mtimeMs) fs.unlinkSync(file);
    } catch { /* Preserve unfamiliar files if the directory changed. */ }
  }
}

function publishOne(source, target) {
  try {
    fs.linkSync(source.file, target);
    return { file: target, identity: source.stat };
  } catch (error) {
    if (!LINK_UNSUPPORTED.has(error.code)) throw error;
    fs.copyFileSync(source.file, target, fs.constants.COPYFILE_EXCL);
    return { file: target, identity: fs.lstatSync(target) };
  }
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
  const identity = fs.lstatSync(directory);
  let closed = false;

  function checkDirectory() {
    const current = fs.lstatSync(directory);
    if (!current.isDirectory() || !sameEntry(current, identity) || fs.realpathSync.native(directory) !== directory) {
      throw new Error('输出临时目录已变化');
    }
  }

  function publish(files, { groupBase } = {}) {
    if (closed) throw new Error('输出临时目录已关闭');
    checkDirectory();
    const sources = files.map(file => {
      if (!path.isAbsolute(file) || path.dirname(path.resolve(file)) !== directory) {
        throw new Error('临时输出文件必须直接位于临时目录内');
      }
      const name = knownName(path.basename(file));
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size <= 0) throw new Error('临时输出文件无效');
      return { file, name, stat };
    });
    if (!sources.length || new Set(sources.map(source => source.name.toLowerCase())).size !== sources.length) {
      throw new Error('临时输出文件清单无效');
    }

    let occupied = new Set(fs.readdirSync(finalDirectory).map(name => name.toLowerCase()));
    for (let index = 0; index < MAX_NAME_ATTEMPTS; index++) {
      const names = sources.map(source => suffixedName(source.name, groupBase, index));
      if (names.some(name => occupied.has(name.toLowerCase()))) continue;
      const published = [];
      try {
        for (let i = 0; i < sources.length; i++) {
          published.push(publishOne(sources[i], path.join(finalDirectory, names[i])));
        }
        return published.map(item => item.file);
      } catch (error) {
        rollback(published);
        if (error.code !== 'EEXIST') throw error;
        occupied = new Set(fs.readdirSync(finalDirectory).map(name => name.toLowerCase()));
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

  return { directory, stagePathFor: name => path.join(directory, knownName(name)), publish, cleanup };
}

module.exports = { STAGE_PREFIX, createOutputStage };
