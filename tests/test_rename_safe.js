const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { previewRename, applyRename } = require('../src/main/tools');

function fixture(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xget-rename-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of files) fs.writeFileSync(path.join(dir, name), name, { flag: 'wx' });
  return dir;
}

const removeIndex = { type: 'index_remove' };
const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');

test('duplicate destinations including Windows case aliases block the entire batch', t => {
  for (const target of ['A', 'a']) {
    const originals = ['01_A.mp4', '02_' + target + '.mp4', '03_other.mp4'];
    const dir = fixture(t, originals);
    const rows = previewRename(dir, removeIndex).files;
    assert.equal(rows.filter(f => f.error).length, 2);
    const result = applyRename(dir, removeIndex);
    assert.equal(result.success, false);
    assert.equal(result.renamed, 0);
    assert.deepEqual(fs.readdirSync(dir).sort(), originals);
    for (const name of originals) assert.equal(read(dir, name), name);
  }
});

test('existing file and directory names reserve their targets', t => {
  const dir = fixture(t, ['01_A.mp4', '02_B.mp4', 'a.mp4']);
  fs.mkdirSync(path.join(dir, 'B.mp4'));
  const result = applyRename(dir, removeIndex);
  assert.equal(result.success, false);
  assert.equal(result.errors.length, 2);
  assert.equal(read(dir, 'a.mp4'), 'a.mp4');
  assert.ok(fs.statSync(path.join(dir, 'B.mp4')).isDirectory());
});

test('invalid Windows filenames and traversal fail before any link is created', t => {
  const dir = fixture(t, ['sample']);
  const link = t.mock.method(fs, 'linkSync', () => { throw new Error('unexpected link'); });
  for (const replace of ['../other', '..\\other', 'C:other', '..', '', 'NUL.mp4', 'COM1', 'name.', 'tail ']) {
    const op = { type: 'replace', value: 'sample', replace };
    assert.ok(previewRename(dir, op).files[0].error);
    assert.equal(applyRename(dir, op).success, false);
  }
  assert.equal(link.mock.callCount(), 0);
  assert.equal(read(dir, 'sample'), 'sample');
});

test('a new source added after preview cannot silently enter the batch', t => {
  const dir = fixture(t, ['01_A']);
  const { previewId } = previewRename(dir, removeIndex);
  fs.writeFileSync(path.join(dir, '02_B'), 'new');
  const result = applyRename(dir, { ...removeIndex, previewId });
  assert.equal(result.success, false);
  assert.equal(read(dir, '01_A'), '01_A');
  assert.equal(read(dir, '02_B'), 'new');
});

test('a competing writer after preflight wins without losing existing names', t => {
  const dir = fixture(t, ['01_A', '02_B']);
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', (source, dest) => {
    if (path.basename(dest) === 'B') fs.writeFileSync(dest, 'competing', { flag: 'wx' });
    link(source, dest);
  });
  const result = applyRename(dir, removeIndex);
  assert.equal(result.success, false);
  assert.equal(result.renamed, 0);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['01_A', '02_B', 'B']);
  assert.equal(read(dir, 'B'), 'competing');
  assert.equal(read(dir, '01_A'), '01_A');
  assert.equal(read(dir, '02_B'), '02_B');
});

test('unsupported hard links fail closed', t => {
  const dir = fixture(t, ['01_A']);
  t.mock.method(fs, 'linkSync', () => { throw new Error('ENOTSUP'); });
  assert.equal(applyRename(dir, removeIndex).success, false);
  assert.equal(read(dir, '01_A'), '01_A');
});

test('an unchanged preview safely renames every selected file', t => {
  const dir = fixture(t, ['01_A.mp4', '02_B.mp4']);
  const { previewId } = previewRename(dir, removeIndex);
  const result = applyRename(dir, { ...removeIndex, previewId });
  assert.equal(result.success, true);
  assert.equal(result.renamed, 2);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['A.mp4', 'B.mp4']);
  assert.equal(read(dir, 'A.mp4'), '01_A.mp4');
  assert.equal(read(dir, 'B.mp4'), '02_B.mp4');
});
