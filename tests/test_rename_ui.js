'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/renderer/js/tools.js'), 'utf8');
const valid = { old: '01_A.mp4', new: 'A.mp4', changed: true, error: null, identity: 'sample-1' };
const preview = { success: true, files: [valid] };

// Run the actual click handlers with no Electron, file operations or native dialogs.
async function harness(overrides = {}) {
  const nodes = new Map();
  function element(id) {
    if (!nodes.has(id)) {
      const handlers = {};
      nodes.set(id, {
        value: '', style: {}, disabled: id === '#rn-apply',
        addEventListener(name, callback) { handlers[name] = callback; },
        // Deliberately dispatch even to disabled controls to check the handler itself.
        emit(name = 'click') { return handlers[name]({ target: this }); },
      });
    }
    return nodes.get(id);
  }
  const calls = [];
  const tools = {
    renameChooseDir: async () => 'C:\\sample',
    renamePreview: async () => preview,
    renameApply: async (...args) => {
      calls.push(args);
      return { success: true, renamed: 1, errors: [] };
    },
    ...overrides,
  };
  element('#rn-type').value = 'index_remove';
  vm.runInNewContext(source, {
    window: { api: { tools } }, confirm: () => true, setTimeout() {},
    document: {
      querySelector: element,
      createElement: () => ({
        get innerHTML() {
          return this.textContent.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
        },
      }),
    },
  });
  await element('#rn-choose').emit();
  return { element, calls, tools, apply: element('#rn-apply'), check: element('#rn-preview') };
}

test('one conflict blocks every row and displays the escaped reason', async () => {
  const conflict = { old: '02_B.mp4', new: 'B.mp4', changed: true, error: '目标名称已存在 <B>' };
  const h = await harness({ renamePreview: async () => ({ success: true, files: [valid, conflict] }) });
  await h.check.emit();
  assert.equal(h.apply.disabled, true);
  assert.match(h.element('#rn-count').textContent, /整批无法执行/);
  assert.match(h.element('#rn-list').innerHTML, /目标名称已存在 &lt;B&gt;/);
  await h.apply.emit();
  assert.equal(h.calls.length, 0);
});

test('changing any operation field or directory and a failed refresh invalidate the approved preview', async () => {
  const h = await harness();
  for (const [selector, event] of [['#rn-value', 'input'], ['#rn-replace', 'input'], ['#rn-type', 'change'], ['#rn-choose', 'click']]) {
    await h.check.emit();
    assert.equal(h.apply.disabled, false);
    await h.element(selector).emit(event);
    assert.equal(h.apply.disabled, true);
    await h.apply.emit();
  }
  await h.check.emit();
  h.tools.renamePreview = async () => ({ success: false, error: '目录不存在' });
  await h.check.emit();
  assert.match(h.element('#rn-list').innerHTML, /目录不存在/);
  await h.apply.emit();
  assert.equal(h.calls.length, 0);
});

test('an older response cannot enable Apply after a newer empty preview', async () => {
  let resolveFirst;
  const first = new Promise(resolve => { resolveFirst = resolve; });
  const h = await harness({ renamePreview: () => first });
  const pending = h.check.emit();
  h.tools.renamePreview = async () => ({ success: true, files: [] });
  await h.check.emit();
  resolveFirst(preview);
  await pending;
  assert.match(h.element('#rn-list').innerHTML, /目录为空/);
  assert.equal(h.apply.disabled, true);
  await h.apply.emit();
  assert.equal(h.calls.length, 0);
});

test('a confirmed preview including file identities is submitted once, even on double click', async () => {
  const h = await harness();
  await h.check.emit();
  const pending = h.apply.emit();
  assert.equal(h.apply.disabled, true);
  assert.equal(h.check.disabled, true);
  await h.apply.emit();
  await pending;
  assert.equal(h.check.disabled, false);
  assert.equal(h.apply.disabled, true);
  await h.apply.emit();
  assert.equal(h.calls.length, 1);
  const [dir, op, files] = h.calls[0];
  assert.equal(dir, 'C:\\sample');
  assert.equal(op.type, 'index_remove');
  assert.equal(files, preview.files);
  assert.equal(files[0].identity, 'sample-1');
  assert.match(h.element('#rn-count').textContent, /已重命名 1 个文件/);
});

test('last-minute conflicts, rollback errors and transport failures stay visible and require a fresh preview', async () => {
  for (const [renameApply, summary, detail] of [
    [async () => ({ success: true, renamed: 0, errors: ['A.mp4 已存在'] }), /整批未执行/, /A\.mp4 已存在/],
    [async () => ({ success: false, error: '目录已变化' }), /目录已变化/, /目录已变化/],
    [async () => ({ success: false, error: '恢复未完成', errors: ['请检查 <A>'] }), /恢复未完成/, /请检查 &lt;A&gt;/],
    [async () => { throw new Error('连接中断'); }, /未能确认执行结果/, /连接中断/],
  ]) {
    const h = await harness({ renameApply });
    await h.check.emit();
    await h.apply.emit();
    assert.equal(h.apply.disabled, true);
    assert.equal(h.check.disabled, false);
    assert.match(h.element('#rn-list').innerHTML, summary);
    assert.match(h.element('#rn-list').innerHTML, detail);
    assert.match(h.element('#toast').className, /error/);
  }
});
