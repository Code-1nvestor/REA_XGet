'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createOutputStage, fileIdentity } = require('../src/main/safe-output');

function fixture(t) {
  const base = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(base, 'xget-race-'));
  t.after(() => {
    assert.equal(fs.realpathSync.native(root), root);
    assert.equal(path.dirname(root), base);
    assert.ok(path.basename(root).startsWith('xget-race-'));
    fs.rmSync(root, { recursive: true, maxRetries: 3 });
  });
  const stage = createOutputStage(root);
  const paths = ['Clip.mp4', 'Clip.en.srt'].map(name => {
    const file = stage.stagePathFor(name);
    fs.writeFileSync(file, name, { flag: 'wx' });
    return file;
  });
  return { root, stage, paths, target: name => path.join(root, name) };
}

for (const copy of [false, true]) {
  test('a late subtitle collision retries the entire group with ' + (copy ? 'exclusive copies' : 'hard links'), t => {
    const { stage, paths, target } = fixture(t);
    const { linkSync, openSync } = fs;
    const contested = target('Clip.en.srt');
    const race = dest => {
      if (dest === contested) fs.writeFileSync(dest, 'other writer', { flag: 'wx' });
    };
    t.mock.method(fs, 'linkSync', (src, dest) => {
      if (copy) throw Object.assign(new Error(), { code: 'ENOTSUP' });
      race(dest);
      linkSync(src, dest);
    });
    let injected = false;
    t.mock.method(fs, 'openSync', (dest, flags, ...args) => {
      if (copy && dest === contested && !injected) {
        assert.equal(flags, 'wx');
        injected = true;
        race(dest);
      }
      return openSync(dest, flags, ...args);
    });
    const result = stage.publish(paths, { groupBase: 'Clip' });
    assert.deepEqual(result, [target('Clip (1).mp4'), target('Clip (1).en.srt')]);
    stage.cleanup();
    assert.equal(fs.existsSync(target('Clip.mp4')), false);
    assert.equal(fs.readFileSync(contested, 'utf8'), 'other writer');
    assert.deepEqual(result.map(file => fs.readFileSync(file, 'utf8')), ['Clip.mp4', 'Clip.en.srt']);
  });
}

test('if another writer replaces the first destination, rollback preserves it and stops', t => {
  const { stage, paths, target } = fixture(t);
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', (source, dest) => {
    if (dest === target('Clip.en.srt')) {
      fs.unlinkSync(target('Clip.mp4'));
      fs.writeFileSync(target('Clip.mp4'), 'external file', { flag: 'wx' });
      throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    }
    link(source, dest);
  });
  assert.throws(() => stage.publish(paths), /已保留/);
  stage.cleanup();
  assert.equal(fs.readFileSync(target('Clip.mp4'), 'utf8'), 'external file');
});

test('a changed or linked temporary file cannot be published under a verified identity', t => {
  const { stage, paths, target } = fixture(t);
  const identities = paths.map(fileIdentity);
  fs.appendFileSync(paths[0], 'after validation');
  assert.throws(() => stage.publish(paths, { identities }), /修改或替换/);
  fs.linkSync(paths[1], target('original.srt'));
  assert.throws(() => stage.publish(paths), /引用/);
  stage.cleanup();
  assert.equal(fs.readFileSync(target('original.srt'), 'utf8'), 'Clip.en.srt');
  assert.equal(fs.existsSync(target('Clip.mp4')), false);
});

test('a replaced temporary directory is never published or recursively removed', t => {
  const { stage, paths, target } = fixture(t);
  fs.renameSync(stage.directory, target('moved-stage'));
  fs.mkdirSync(stage.directory);
  fs.writeFileSync(paths[0], 'other task', { flag: 'wx' });
  assert.throws(() => stage.publish([paths[0]]), /临时目录已变化/);
  assert.throws(() => stage.cleanup(), /临时目录已变化/);
  assert.equal(fs.readFileSync(paths[0], 'utf8'), 'other task');
});

test('copy fallback handles short writes and discards only its own partial output on disk full', t => {
  const { stage, paths, target } = fixture(t);
  const data = Buffer.alloc(1024 * 1024 + 7, 0x31);
  data[data.length - 1] = 0x32;
  fs.writeFileSync(paths[0], data);
  const { writeSync } = fs;
  let writes = 0;
  t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error(), { code: 'ENOTSUP' }); });
  t.mock.method(fs, 'writeSync', (fd, buffer, offset, length) => {
    if (++writes === 2) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    return writeSync(fd, buffer, offset, Math.min(length, 65536));
  });
  assert.throws(() => stage.publish([paths[0]]), { code: 'ENOSPC' });
  assert.equal(fs.existsSync(target('Clip.mp4')), false);
  assert.deepEqual(fs.readFileSync(paths[0]), data);
  const [published] = stage.publish([paths[0]]);
  stage.cleanup();
  assert.deepEqual(fs.readFileSync(published), data);
});

test('Windows unsafe names cannot enter staging even on another operating system', t => {
  const { stage } = fixture(t);
  for (const name of ['.', '..', 'x?', 'a. ', 'NUL.mp4', 'LPT².srt', 'COM1.en.vtt', 'a:b', 'a/b', 'a\\b', 'x'.repeat(256)]) {
    assert.throws(() => stage.stagePathFor(name), /文件名/);
  }
  stage.cleanup();
});
