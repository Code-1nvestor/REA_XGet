'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const test = require('node:test');
const { previewRename, applyRename } = require('../src/main/tools');

const removeIndex = { type: 'index_remove' };

function fixture(t, names = ['01_A.mp4', '02_B.mp4']) {
  const base = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(base, 'xget-batch-'));
  t.after(() => {
    assert.equal(fs.realpathSync.native(dir), dir);
    assert.equal(path.dirname(dir), base);
    assert.ok(path.basename(dir).startsWith('xget-batch-'));
    fs.rmSync(dir, { recursive: true, maxRetries: 3 });
  });
  const file = name => path.join(dir, name);
  const write = (name, data) => fs.writeFileSync(file(name), data, { flag: 'wx' });
  const read = name => fs.readFileSync(file(name), 'utf8');
  names.forEach(name => write(name, name));
  function originalNames(extra = []) {
    assert.deepEqual(fs.readdirSync(dir).sort(), [...names, ...extra].sort());
    for (const name of names) assert.equal(read(name), name);
  }
  return { file, dir, write, read, originalNames };
}

test('one collision blocks even unrelated valid rows in the same batch', t => {
  for (const occupied of ['02_a.mp4', 'a.mp4']) {
    const { dir, originalNames } = fixture(t, ['01_A.mp4', occupied, '03_C.mp4']);
    const preview = previewRename(dir, removeIndex);
    const result = applyRename(dir, removeIndex, preview.files);
    assert.equal(result.success, false);
    assert.equal(result.renamed, 0);
    assert.match(result.errors[0], /已存在|重复/);
    originalNames();
  }
});

test('invalid names, aliases and case-only changes are rejected before the first write', t => {
  const { dir, originalNames } = fixture(t, ['old']);
  const link = t.mock.method(fs, 'linkSync', () => assert.fail('invalid target'));
  for (const replace of ['OLD', '', '..', 'a ', 'a.', '../foo', 'a\\b', 'C:foo', 'A*', 'foo\x01', 'NUL.en.txt', 'COm¹.txt', 'CON .srt', 'x'.repeat(256)]) {
    const op = { type: 'replace', value: 'old', replace };
    assert.ok(previewRename(dir, op).files[0].error, replace);
    assert.equal(applyRename(dir, op).success, false);
  }
  assert.equal(link.mock.callCount(), 0);
  originalNames();
});

test('a different file under the same name invalidates an approved preview', t => {
  const { dir, file, read } = fixture(t);
  const preview = previewRename(dir, removeIndex);
  const replacement = path.join(dir, 'replacement');
  fs.writeFileSync(replacement, 'swapped!', { flag: 'wx' });
  fs.unlinkSync(file('02_B.mp4'));
  fs.renameSync(replacement, file('02_B.mp4'));
  const result = applyRename(dir, removeIndex, preview.files);
  assert.equal(result.success, false);
  assert.match(result.error, /重新预览/);
  assert.equal(read('02_B.mp4'), 'swapped!');
  assert.equal(read('01_A.mp4'), '01_A.mp4');
});

test('occupation of the second target after preflight leaves the competing file and both old names', t => {
  const { dir, file, read, write, originalNames } = fixture(t);
  const { linkSync } = fs;
  t.mock.method(fs, 'linkSync', (source, target) => {
    if (target === file('B.mp4')) write('B.mp4', 'competitor');
    linkSync(source, target);
  });
  const result = applyRename(dir, removeIndex);
  assert.equal(result.success, false);
  assert.equal(result.renamed, 0);
  assert.match(result.errors[0], /占用/);
  assert.equal(read('B.mp4'), 'competitor');
  originalNames(['B.mp4']);
});

for (const occupied of [false, true]) {
  test('failure removing the second old name ' + (occupied ? 'keeps the first output if restoration is blocked' : 'restores the complete batch'), t => {
    const { dir, file, read, write, originalNames } = fixture(t);
    const { renameSync } = fs;
    t.mock.method(fs, 'renameSync', (source, dest) => {
      if (source === file('02_B.mp4')) {
        if (occupied) write('01_A.mp4', 'new file');
        throw Object.assign(new Error('locked'), { code: 'EBUSY' });
      }
      renameSync(source, dest);
    });
    const result = applyRename(dir, removeIndex);
    assert.equal(result.success, false);
    if (occupied) {
      assert.match(result.error, /手动核对/);
      assert.match(result.errors.join(' '), /01_A.mp4/);
      assert.equal(read('01_A.mp4'), 'new file');
      assert.equal(read('A.mp4'), '01_A.mp4');
      assert.equal(read('02_B.mp4'), '02_B.mp4');
      assert.equal(fs.existsSync(file('B.mp4')), false);
      const recovery = fs.readdirSync(dir).find(name => name.startsWith('.xget-rename-'));
      const [held] = fs.readdirSync(file(recovery));
      assert.equal(read(path.join(recovery, held)), '01_A.mp4');
      assert.ok(result.errors.some(message => message.includes(held)));
    } else {
      assert.equal(result.renamed, 0);
      originalNames();
    }
  });
}

test('approved normal batch also works on the exclusive-copy fallback', t => {
  const { dir, read } = fixture(t);
  const { files } = previewRename(dir, removeIndex);
  t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error(), { code: 'ENOTSUP' }); });
  const result = applyRename(dir, removeIndex, JSON.parse(JSON.stringify(files)));
  assert.equal(result.success, true);
  assert.equal(result.renamed, 2);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['A.mp4', 'B.mp4']);
  assert.equal(read('A.mp4'), '01_A.mp4');
  assert.equal(read('B.mp4'), '02_B.mp4');
});

test('same-size replacement after exclusive copy is never accepted as our file', t => {
  const { dir, file, read, write, originalNames } = fixture(t);
  const { openSync, closeSync } = fs;
  write('replacement', 'swapped!');
  let watched;
  t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error(), { code: 'ENOTSUP' }); });
  t.mock.method(fs, 'openSync', (target, flags, ...rest) => {
    const fd = openSync(target, flags, ...rest);
    if (target === file('A.mp4') && flags === 'wx') watched = fd;
    return fd;
  });
  t.mock.method(fs, 'closeSync', fd => {
    closeSync(fd);
    if (fd !== watched) return;
    watched = undefined;
    fs.renameSync(file('A.mp4'), file('moved'));
    fs.renameSync(file('replacement'), file('A.mp4'));
  });
  const result = applyRename(dir, removeIndex);
  assert.equal(result.success, false);
  assert.equal(read('A.mp4'), 'swapped!');
  originalNames(['A.mp4', 'moved']);
});

test('if the new name disappears while parking the old one, the private copy restores it', t => {
  const { dir, file, originalNames } = fixture(t);
  const { renameSync } = fs;
  t.mock.method(fs, 'renameSync', (source, dest) => {
    if (source === file('01_A.mp4')) fs.unlinkSync(file('A.mp4'));
    renameSync(source, dest);
  });
  const result = applyRename(dir, removeIndex);
  assert.equal(result.success, false);
  assert.equal(result.renamed, 0);
  originalNames();
});

test('last-moment old-name substitution is retained for inspection, never unlinked', t => {
  const { dir, file, read, write } = fixture(t);
  const { renameSync } = fs;
  t.mock.method(fs, 'renameSync', (source, dest) => {
    if (source === file('01_A.mp4')) {
      renameSync(source, file('moved'));
      write('01_A.mp4', 'other app');
    }
    renameSync(source, dest);
  });
  const result = applyRename(dir, removeIndex);
  assert.equal(result.success, false);
  assert.match(result.error, /手动核对/);
  const recovery = fs.readdirSync(dir).find(name => name.startsWith('.xget-rename-'));
  const [held] = fs.readdirSync(file(recovery));
  assert.equal(read(path.join(recovery, held)), 'other app');
  assert.equal(read('moved'), '01_A.mp4');
  assert.equal(read('02_B.mp4'), '02_B.mp4');
});
