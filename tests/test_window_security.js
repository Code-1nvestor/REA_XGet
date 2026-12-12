'use strict';

// No Electron runtime, personal profiles, web requests or real downloads.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');
const { secureWindow, secureSessions } = require('../src/main/window-security');

const renderer = path.resolve(__dirname, '../src/renderer');
const home = pathToFileURL(path.join(renderer, 'newtab.html')).href;
const partition = 'persist:xget-browser';
const page = 'https://example.invalid/video';
const rejected = ['file:///other.html', home + '?x', 'data:text/plain,x', 'mailto:a@example.invalid',
  'javascript:void(0)', 'https://user:pass@example.invalid/', 'invalid'];

function prevented(target, name, props = {}, ...args) {
  let blocked = false;
  target.emit(name, { ...props, preventDefault() { blocked = true; } }, ...args);
  return blocked;
}

class Contents extends EventEmitter {
  loads = [];
  setWindowOpenHandler(fn) { this.open = fn; }
  async loadURL(url) { this.loads.push(url); }
}

class Session extends EventEmitter {
  webRequest = { onBeforeRequest: fn => { this.before = fn; } };
  setPermissionCheckHandler(fn) { this.check = fn; }
  setPermissionRequestHandler(fn) { this.request = fn; }
  setDevicePermissionHandler(fn) { this.device = fn; }
  setDisplayMediaRequestHandler(fn) { this.display = fn; }

  blocked(url, resourceType) {
    let blocked;
    this.before({ url, resourceType }, result => { blocked = result.cancel; });
    return blocked;
  }
}

test('both sessions reject permissions and direct downloads, only guest navigation is filtered', () => {
  const local = new Session(), browser = new Session();
  secureSessions({ defaultSession: local, fromPartition(key) {
    assert.equal(key, partition);
    return browser;
  } });
  for (const target of [local, browser]) {
    for (const permission of ['openExternal', 'media', 'notifications', 'clipboard-read', 'fileSystem']) {
      assert.equal(target.check(null, permission), false);
      let decision;
      target.request(null, permission, value => { decision = value; });
      assert.equal(decision, false);
    }
    assert.equal(target.device({}), false);
    let streams;
    target.display({}, value => { streams = value; });
    assert.equal(streams, null);
    assert.equal(prevented(target, 'will-download'), true);
  }
  assert.equal(local.before, undefined);
  for (const url of rejected) assert.equal(browser.blocked(url, 'mainFrame'), true);
  for (const url of [home, page]) assert.equal(browser.blocked(url, 'mainFrame'), false);
  assert.equal(browser.blocked(home, 'subFrame'), true);
  assert.equal(browser.blocked('file:///local.mp4', 'media'), true);
  assert.equal(browser.blocked('blob:https://example.invalid/media', 'media'), false);
});

test('app and float windows cannot navigate, pop out or attach an unexpected guest', () => {
  for (const main of [true, false]) {
    const host = new Contents();
    secureWindow({ webContents: host }, main);
    assert.equal(host.open({ url: page }).action, 'deny');
    for (const name of ['will-navigate', 'will-frame-navigate', 'will-redirect']) {
      assert.equal(prevented(host, name, { url: page }), true);
    }
    for (const extra of [{ partition: 'persist:other' }, { src: page }, { src: home + '#x' },
      { webpreferences: 'plugins' }, { allowpopups: true }]) {
      assert.equal(prevented(host, 'will-attach-webview', {}, {}, { src: home, partition, ...extra }), true);
    }
    const prefs = { preload: 'local.js', preloadURL: 'file:///local.js', nodeIntegration: true, sandbox: false };
    const params = { src: home, partition, preload: prefs.preload };
    assert.equal(prevented(host, 'will-attach-webview', {}, prefs, params), !main);
    if (main) {
      assert.equal(params.preload, undefined);
      assert.equal(prefs.preload, undefined);
      assert.equal(prefs.preloadURL, undefined);
      for (const key of ['sandbox', 'contextIsolation', 'webSecurity']) assert.equal(prefs[key], true);
      for (const key of ['nodeIntegration', 'nodeIntegrationInWorker', 'nodeIntegrationInSubFrames',
        'allowRunningInsecureContent', 'webviewTag', 'plugins']) assert.equal(prefs[key], false);
    }
  }
});

test('guest may browse HTTP(S) and home, never spawns another window or guest', () => {
  const host = new Contents(), guest = new Contents();
  secureWindow({ webContents: host }, true);
  host.emit('did-attach-webview', {}, guest);
  for (const name of ['will-navigate', 'will-frame-navigate', 'will-redirect']) {
    for (const url of [home, page, 'http://example.invalid/']) {
      assert.equal(prevented(guest, name, { url, isMainFrame: true }), false);
    }
    for (const url of rejected) assert.equal(prevented(guest, name, { url, isMainFrame: true }), true);
  }
  assert.equal(prevented(guest, 'will-frame-navigate', { url: home, isMainFrame: false }), true);
  assert.equal(prevented(guest, 'will-attach-webview'), true);
  for (const url of [...rejected, home, page]) assert.equal(guest.open({ url }).action, 'deny');
  assert.equal(guest.open({ url: page, postBody: {} }).action, 'deny');
  assert.deepEqual(guest.loads, [page]);
});

test('local pages enforce CSP without inline scripts or unrestricted popups', () => {
  for (const name of ['index', 'floatball', 'newtab']) {
    const html = fs.readFileSync(path.join(renderer, name + '.html'), 'utf8');
    assert.match(html, /http-equiv="Content-Security-Policy" content="default-src 'none'/);
    if (name !== 'newtab') assert.match(html, /script-src 'self'[;"]/);
    assert.doesNotMatch(html, /<script\s*>|\sallowpopups\b|\son\w+=/i);
    for (const [, source] of html.matchAll(/<script src="([^"]+)"/g)) {
      assert.ok(fs.existsSync(path.resolve(renderer, source)));
    }
  }
});

test('address bar validates web URLs and home uses the guest loadURL API', () => {
  const elements = new Map(), loads = [];
  function querySelector(selector) {
    if (!elements.has(selector)) elements.set(selector, {
      addEventListener(event, callback) { this[event] = callback; },
      async loadURL(url) { loads.push(url); },
    });
    return elements.get(selector);
  }
  vm.runInNewContext(fs.readFileSync(path.join(renderer, 'js/browser.js'), 'utf8'), {
    URL, document: { querySelector }, window: {}, location: { href: new URL('index.html', home).href },
  });
  const bar = querySelector('#bw-url');
  for (const value of [page, 'example.invalid', 'file:///other', 'https://user@example.invalid', 'javascript:void(0)']) {
    bar.value = value;
    bar.keydown({ key: 'Enter' });
  }
  querySelector('#bw-home').click();
  assert.deepEqual(loads, [page, 'https://example.invalid/', home]);
  assert.equal(bar.value, '');
});
