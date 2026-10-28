'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
function event() { const listeners = []; return { addListener: cb => listeners.push(cb), emit: (...args) => listeners.forEach(cb => cb(...args)) }; }
const settle = () => new Promise(resolve => setImmediate(resolve));
function harness() {
  const saved = {}, outgoing = [], ports = [];
  let allowed = true, reads = 0;
  const chrome = {
    runtime: { id: 'test-extension', getURL: p => `chrome-extension://test-extension/${p}`, onMessage: event(), onStartup: event(), connectNative() {
      const port = { onMessage: event(), onDisconnect: event(), postMessage: message => outgoing.push(message), disconnect() { port.onDisconnect.emit(); } };
      ports.push(port);
      setImmediate(() => port.onMessage.emit({ type: 'connected' })); return port;
    } },
    permissions: { contains: async () => allowed, remove: async () => { if (allowed) { allowed = false; chrome.permissions.onRemoved.emit({ origins: ['https://*.youtube.com/*'] }); } }, onRemoved: event() },
    storage: { local: { get: async () => ({ ...saved }), set: async patch => Object.assign(saved, patch) } },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    cookies: { getAll: async query => { assert.equal(query.domain, 'youtube.com'); reads++; return [{ domain: '.youtube.com', name: 'TEST_ONLY', value: `snapshot-${reads}`, session: true, path: '/' }]; } },
    alarms: { create() {}, onAlarm: event() },
  };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../resources/chrome-extension/background.js'), 'utf8'), { chrome, setTimeout, clearTimeout });
  const request = type => new Promise(resolve => chrome.runtime.onMessage.emit({ type }, { id: chrome.runtime.id, url: chrome.runtime.getURL('popup.html') }, resolve));
  return { chrome, saved, outgoing, ports, request, get reads() { return reads; }, set allowed(value) { allowed = value; } };
}
test('extension needs explicit authorization, returns fresh YouTube-only state and clears authorization on expiry', async () => {
  const h = harness(); await settle(); assert.equal(h.ports.length, 0); assert.equal(h.reads, 0);
  assert.equal((await h.request('authorize')).authorized, true);
  assert.equal(h.outgoing[0].type, 'authorized');
  const port = h.ports[0];
  for (let n = 1; n <= 2; n++) {
    port.onMessage.emit({ type: 'cookies-request', site: 'youtube', id: String(n).repeat(32) }); await settle();
    assert.equal(h.outgoing.at(-1).cookies[0].value, `snapshot-${n}`);
  }
  assert.equal(JSON.stringify(h.saved).includes('snapshot'), false);
  port.onMessage.emit({ type: 'cookies-request', site: 'other', id: 'a'.repeat(32) }); await settle(); assert.equal(h.reads, 2);
  port.onMessage.emit({ type: 'reauth-required' }); await settle();
  assert.equal(h.saved.authorized, false); assert.equal(h.saved.needsReauth, true);
  assert.match((await h.request('status')).error, /重新授权/);
  port.onMessage.emit({ type: 'cookies-request', site: 'youtube', id: 'b'.repeat(32) }); await settle();
  assert.equal(h.reads, 2); assert.equal(h.outgoing.at(-1).error, 'REAUTH_REQUIRED');
  assert.equal((await h.request('authorize')).authorized, true);
  await h.request('revoke'); assert.equal(h.saved.authorized, false);
  port.onMessage.emit({ type: 'cookies-request', site: 'youtube', id: 'c'.repeat(32) }); await settle(); assert.equal(h.reads, 2);
});
test('denied host permission and unrelated extension pages cannot authorize or read cookies', async () => {
  const h = harness(); h.allowed = false;
  const denied = await h.request('authorize'); assert.match(denied.error, /需要允许/); assert.equal(h.ports.length, 0);
  h.chrome.runtime.onMessage.emit({ type: 'authorize' }, { id: 'another-extension', url: 'https://example.com' }, () => assert.fail('untrusted response'));
  await settle(); assert.equal(h.reads, 0); assert.equal(h.saved.authorized, undefined);
});
