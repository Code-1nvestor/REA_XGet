const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const formats = require('../src/shared/format-selection');

const fixture = {
  formats: [
    { format_id: 'sb0', height: 2160, vcodec: 'none', acodec: 'none', ext: 'mhtml' },
    { format_id: '18', height: 360, vcodec: 'avc1', acodec: 'mp4a', ext: 'mp4' },
    { format_id: '137', height: 1080, vcodec: 'avc1', acodec: 'none', ext: 'mp4' },
    { format_id: '22', height: 1080, vcodec: 'avc1', acodec: 'mp4a', ext: 'mp4' },
    { format_id: '313', height: 2160, vcodec: 'vp9', acodec: 'none', ext: 'webm' },
    { format_id: '271', height: 1440, vcodec: 'vp9', acodec: 'none', ext: 'webm' },
    { format_id: '140', height: null, vcodec: 'none', acodec: 'mp4a', ext: 'm4a' },
  ],
};

test('4K video-only remains selectable with audio, without falling back to lower combined video', () => {
  const options = formats.optionsForInfo(fixture);
  assert.deepEqual(options.slice(0, 4).map(option => option.value), [2160, 1440, 1080, 360].map(formats.selectorForHeight));
  assert.equal(options[0].value, 'bestvideo[height=2160]+bestaudio/best[height=2160][acodec!=none][vcodec!=none]');
  assert.equal(options[0].label, '4K（2160p）');
  // Both alternatives constrain height: even the combined fallback cannot
  // select the fixture's 1080p stream when the user requested 2160p.
  for (const alternative of options[0].value.split('/')) {
    assert.ok(alternative.includes('[height=2160]'));
    assert.equal(alternative.includes('<='), false);
  }
  assert.deepEqual(options.slice(-2), [
    { value: formats.AUTO_SELECTOR, label: '自动（最高画质）' },
    { value: 'bestaudio', label: '仅音频' },
  ]);
  assert.equal(options.some(option => /MP4|WEBM/i.test(option.label)), false);
});

test('options sort and deduplicate actual video heights; audio, storyboards, DRM and invalid heights are excluded', () => {
  const input = { formats: [
    { height: 720, vcodec: 'avc1' },
    { height: 2160, vcodec: 'none' },
    { height: 4320, vcodec: 'av01', has_drm: true },
    { height: 1080, ext: 'mhtml' },
    { height: 720, vcodec: 'vp9' },
    { height: 480, vcodec: 'avc1', has_drm: false },
    ...[undefined, NaN, Infinity, 0, -1, 1080.5, 16385, Number.MAX_SAFE_INTEGER, '1080'].map(height => ({ height, vcodec: 'avc1' })),
    null,
  ] };
  assert.deepEqual(formats.optionsForInfo(input).slice(0, -2).map(option => option.value), [720, 480].map(formats.selectorForHeight));
});

test('missing or invalid heights put automatic selection first', () => {
  for (const input of [undefined, null, {}, { formats: null }, { formats: [] }, { formats: [{ height: 100, vcodec: 'none' }] }]) {
    assert.deepEqual(formats.optionsForInfo(input), [
      { value: formats.AUTO_SELECTOR, label: '自动（最高画质）' },
      { value: 'bestaudio', label: '仅音频' },
    ]);
  }
});

test('height selectors validate their bounds and keep an exact combined fallback', () => {
  for (const height of [1, 2160, 16384]) {
    assert.equal(formats.selectorForHeight(height), `bestvideo[height=${height}]+bestaudio/best[height=${height}][acodec!=none][vcodec!=none]`);
  }
  for (const height of [undefined, null, '2160', 0, -1, 2160.5, 16385, NaN, Infinity]) {
    assert.throws(() => formats.selectorForHeight(height), RangeError);
  }
});

test('legacy quality presets become exact selections while automatic and audio policies remain explicit', () => {
  assert.equal(formats.AUTO_SELECTOR, 'bestvideo*+bestaudio/best[acodec!=none][vcodec!=none]');
  for (const input of [undefined, null, '', 'best']) assert.equal(formats.normalizeSelector(input), formats.AUTO_SELECTOR);
  assert.equal(formats.normalizeSelector('best[height<=2160]'), formats.selectorForHeight(2160));
  assert.equal(formats.normalizeSelector('best[height<=1080]'), formats.selectorForHeight(1080));
  for (const input of [undefined, 'best', 'best[height<=2160]', '313+140']) assert.equal(formats.normalizeSelector(input, true), 'bestaudio/best');
  for (const input of ['313+140', 'bestaudio', formats.selectorForHeight(2160), 'bestvideo[height<=720]+bestaudio']) {
    assert.equal(formats.normalizeSelector(input), input);
  }
  assert.throws(() => formats.normalizeSelector('best[height<=0]'), RangeError);
  assert.throws(() => formats.normalizeSelector('best[height<=16385]'), RangeError);
  assert.throws(() => formats.normalizeSelector(2160), TypeError);
});

test('same module loads in a browser without CommonJS and exports XGetFormats', () => {
  const context = vm.createContext({});
  const source = fs.readFileSync(path.join(__dirname, '../src/shared/format-selection.js'), 'utf8');
  vm.runInContext(source, context);
  assert.ok(context.XGetFormats);
  assert.equal(context.XGetFormats.AUTO_SELECTOR, formats.AUTO_SELECTOR);
  assert.equal(context.XGetFormats.selectorForHeight(2160), formats.selectorForHeight(2160));
  assert.equal(context.XGetFormats.optionsForInfo(fixture)[0].value, formats.optionsForInfo(fixture)[0].value);
});
