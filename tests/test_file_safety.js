'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createOutputStage } = require('../src/main/safe-output');
const tools = require('../src/main/tools');
const converter = require('../src/main/converter');

function tempDirectory(prefix) {
  const base = fs.realpathSync(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(base, prefix));
  assert.equal(fs.realpathSync(directory), directory);
  assert.equal(path.dirname(directory), base);
  assert.ok(path.basename(directory).startsWith('xget-'));
  return directory;
}

function removeDirectory(directory) {
  const base = fs.realpathSync(os.tmpdir());
  const resolved = fs.realpathSync(directory);
  assert.equal(path.dirname(resolved), base);
  assert.ok(path.basename(resolved).startsWith('xget-'));
  fs.rmSync(resolved, { recursive: true, force: true });
}

test('publishing never replaces an existing file and cleans its stage', () => {
  const root = tempDirectory('xget-output-safety-');
  try {
    const existing = path.join(root, 'video.mp4');
    fs.writeFileSync(existing, 'old');
    const stage = createOutputStage(root);
    const staged = stage.stagePathFor('video.mp4');
    fs.writeFileSync(staged, 'new');

    const [published] = stage.publish([staged]);
    assert.notEqual(path.basename(published), 'video.mp4');
    assert.equal(fs.readFileSync(existing, 'utf8'), 'old');
    assert.equal(fs.readFileSync(published, 'utf8'), 'new');
    stage.cleanup();
    assert.equal(fs.existsSync(stage.directory), false);
  } finally {
    removeDirectory(root);
  }
});

test('a failed multi-file publish rolls back only files created by that call', () => {
  const root = tempDirectory('xget-output-rollback-');
  const outside = path.join(root, 'outside.txt');
  try {
    const stage = createOutputStage(root);
    const first = stage.stagePathFor('first.txt');
    fs.writeFileSync(first, 'first');
    fs.writeFileSync(outside, 'outside');

    assert.throws(() => stage.publish([first, outside]), /临时输出文件/);
    assert.equal(fs.existsSync(path.join(root, 'first.txt')), false);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'outside');
    stage.cleanup();
  } finally {
    removeDirectory(root);
  }
});

test('batch rename rejects duplicate destinations before touching files', () => {
  const root = tempDirectory('xget-rename-safety-');
  try {
    fs.writeFileSync(path.join(root, '01_A.mp4'), 'one');
    fs.writeFileSync(path.join(root, '02_A.mp4'), 'two');
    const preview = tools.previewRename(root, { type: 'index_remove' });
    assert.equal(preview.success, true);
    const result = tools.applyRename(root, { type: 'index_remove' });
    assert.equal(result.success, false);
    assert.match(result.error, /整批未执行/);
    assert.equal(result.renamed, 0);
    assert.ok(result.errors.length >= 2);
    assert.equal(fs.existsSync(path.join(root, '01_A.mp4')), true);
    assert.equal(fs.existsSync(path.join(root, '02_A.mp4')), true);
    assert.equal(fs.existsSync(path.join(root, 'A.mp4')), false);
  } finally {
    removeDirectory(root);
  }
});

test('rename preview marks duplicate and existing directory destinations', () => {
  const root = tempDirectory('xget-rename-preview-safety-');
  try {
    fs.writeFileSync(path.join(root, '01_A.mp4'), 'one');
    fs.writeFileSync(path.join(root, '02_A.mp4'), 'two');
    fs.mkdirSync(path.join(root, 'A.mp4'));
    const preview = tools.previewRename(root, { type: 'index_remove' });
    assert.equal(preview.success, true);
    const changed = preview.files.filter((file) => file.changed);
    assert.equal(changed.length, 2);
    assert.ok(changed.every((file) => /目标名称已存在/.test(file.error)));
    assert.ok(changed.every((file) => /批次内目标名称重复/.test(file.error)));
    const result = tools.applyRename(root, { type: 'index_remove' }, preview.files);
    assert.equal(result.renamed, 0);
    assert.equal(fs.existsSync(path.join(root, '01_A.mp4')), true);
    assert.equal(fs.existsSync(path.join(root, '02_A.mp4')), true);
    assert.equal(fs.statSync(path.join(root, 'A.mp4')).isDirectory(), true);
  } finally {
    removeDirectory(root);
  }
});

test('rename apply rejects a preview snapshot after the directory changes', () => {
  const root = tempDirectory('xget-rename-snapshot-safety-');
  try {
    fs.writeFileSync(path.join(root, 'clip.mp4'), 'clip');
    const preview = tools.previewRename(root, { type: 'add_tail', value: '_new' });
    fs.writeFileSync(path.join(root, 'added.mp4'), 'added');
    const result = tools.applyRename(root, { type: 'add_tail', value: '_new' }, preview.files);
    assert.equal(result.success, false);
    assert.match(result.error, /变化/);
    assert.equal(fs.existsSync(path.join(root, 'clip.mp4')), true);
  } finally {
    removeDirectory(root);
  }
});

test('cache cleanup stays inside the application cache directory', () => {
  const root = tempDirectory('xget-clean-safety-');
  const appRoot = path.join(root, 'XGetClone');
  const cache = path.join(appRoot, 'cache');
  const external = path.join(root, 'external.txt');
  try {
    fs.mkdirSync(cache, { recursive: true });
    fs.writeFileSync(path.join(cache, 'cache.bin'), 'cache');
    fs.writeFileSync(external, 'keep');
    const scan = tools.scanClean(cache);
    assert.equal(scan.success, true);
    const result = tools.runClean(['cache'], cache);
    assert.equal(result.success, true);
    assert.equal(fs.existsSync(path.join(cache, 'cache.bin')), false);
    assert.equal(fs.readFileSync(external, 'utf8'), 'keep');
    assert.equal(result.freed, 5);
  } finally {
    removeDirectory(root);
  }
});

test('cache cleanup rejects linked roots and skips linked children', () => {
  const root = tempDirectory('xget-cache-link-safety-');
  const appRoot = path.join(root, 'XGetClone');
  const cache = path.join(appRoot, 'cache');
  const outside = path.join(root, 'outside');
  const linkedRoot = path.join(root, 'XGetClone-link');
  const linkedChild = path.join(cache, 'outside-link');
  try {
    fs.mkdirSync(cache, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(cache, 'owned.bin'), 'owned');
    fs.writeFileSync(path.join(outside, 'keep.bin'), 'keep');
    try { fs.symlinkSync(appRoot, linkedRoot, 'junction'); } catch (error) { /* Junctions may be unavailable in restricted test hosts. */ }
    try { fs.symlinkSync(outside, linkedChild, 'junction'); } catch (error) { /* Same fallback. */ }

    if (fs.existsSync(linkedRoot)) {
      assert.equal(tools.scanClean(path.join(linkedRoot, 'cache')).success, false);
    }
    const result = tools.runClean(['cache'], cache);
    assert.equal(result.success, true);
    assert.equal(fs.existsSync(path.join(cache, 'owned.bin')), false);
    assert.equal(fs.existsSync(path.join(outside, 'keep.bin')), true);
    if (fs.existsSync(linkedChild)) assert.equal(fs.existsSync(path.join(outside, 'keep.bin')), true);
  } finally {
    try { if (fs.existsSync(linkedChild)) fs.unlinkSync(linkedChild); } catch (error) { /* best effort */ }
    try { if (fs.existsSync(linkedRoot)) fs.unlinkSync(linkedRoot); } catch (error) { /* best effort */ }
    removeDirectory(root);
  }
});

test('diagnostic write probe does not touch a pre-existing fixed-name file', () => {
  const root = tempDirectory('xget-diagnose-safety-');
  const fixed = path.join(root, '.write_test');
  try {
    fs.writeFileSync(fixed, 'keep');
    tools.runDiagnose({
      tools: { ytDlp: false, ffmpeg: false, ffprobe: false },
      config: { downloadDir: root, cacheDir: root, proxy: { enabled: false }, useCookies: false, privacyMode: false, cookieBrowser: 'chrome' },
    });
    assert.equal(fs.readFileSync(fixed, 'utf8'), 'keep');
  } finally {
    removeDirectory(root);
  }
});

test('ffprobe startup failures resolve as a diagnostic result', async () => {
  const root = tempDirectory('xget-probe-safety-');
  const input = path.join(root, 'input.mp4');
  try {
    fs.writeFileSync(input, 'not media');
    const result = await converter.probeFile(path.join(root, 'missing-ffprobe.exe'), input);
    assert.equal(result.success, false);
    assert.match(result.error, /ffprobe|spawn|ENOENT/i);
  } finally {
    removeDirectory(root);
  }
});
