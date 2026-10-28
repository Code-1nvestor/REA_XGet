'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
function event() { const listeners = []; return { addListener: cb => listeners.push(cb), emit: (...args) => listeners.forEach(cb => cb(...args)) }; }
const settle = () => new Promise(resolve => setImmediate(resolve));
function harness({ savedAuthorization = false, autoAck = true, legacy = false, greeting = true } = {}) {
  const saved = { authorized: savedAuthorization }, outgoing = [], ports = [], timers = new Map();
  let allowed = true, reads = 0, timerCounter = 0;
  const chrome = {
    runtime: { id: 'test-extension', getURL: p => `chrome-extension://test-extension/${p}`, onMessage: event(), onStartup: event(), connectNative() {
      const id = String(ports.length + 1).repeat(32);
      const port = { onMessage: event(), onDisconnect: event(), closed: false, id, postMessage(message) {
        if (port.closed) throw Error('closed');
        outgoing.push(message);
        if (autoAck && message.type === 'authorized') setImmediate(() => port.onMessage.emit({ type: 'authorization-confirmed', protocol: 2, connectionId: id, requestId: message.requestId }));
      }, disconnect() { if (!port.closed) { port.closed = true; port.onDisconnect.emit(); } } };
      ports.push(port);
      if (greeting) setImmediate(() => port.onMessage.emit(legacy ? { type: 'connected' } : { type: 'connected', protocol: 2, connectionId: id, instanceId: String(ports.length).repeat(8), needsReauth: false }));
      return port;
    } },
    permissions: { contains: async () => allowed, remove: async () => { if (allowed) { allowed = false; chrome.permissions.onRemoved.emit({ origins: ['https://*.youtube.com/*'] }); } }, onRemoved: event() },
    storage: { local: { get: async () => ({ ...saved }), set: async patch => Object.assign(saved, patch) } },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    cookies: { getAll: async query => { assert.equal(query.domain, 'youtube.com'); reads++; return [{ domain: '.youtube.com', name: 'TEST_ONLY', value: `snapshot-${reads}`, session: true, path: '/' }]; } },
    alarms: { create() {}, onAlarm: event() },
  };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../resources/chrome-extension/background.js'), 'utf8'), { chrome, crypto, setTimeout: cb => { const id = ++timerCounter; timers.set(id, cb); return id; }, clearTimeout: id => timers.delete(id) });
  const request = type => new Promise(resolve => chrome.runtime.onMessage.emit({ type }, { id: chrome.runtime.id, url: chrome.runtime.getURL('popup.html') }, resolve));
  return { chrome, saved, outgoing, ports, request, expire: () => { for (const cb of [...timers.values()]) cb(); }, get reads() { return reads; }, set allowed(value) { allowed = value; } };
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
  h.ports.at(-1).onMessage.emit({ type: 'cookies-request', site: 'youtube', id: 'c'.repeat(32) }); await settle(); assert.equal(h.reads, 2);
});
test('denied host permission and unrelated extension pages cannot authorize or read cookies', async () => {
  const h = harness(); h.allowed = false;
  const denied = await h.request('authorize'); assert.match(denied.error, /需要允许/); assert.equal(h.ports.length, 0);
  h.chrome.runtime.onMessage.emit({ type: 'authorize' }, { id: 'another-extension', url: 'https://example.com' }, () => assert.fail('untrusted response'));
  await settle(); assert.equal(h.reads, 0); assert.equal(h.saved.authorized, false);
});
test('connected greeting is insufficient: authorization requires the matching app ACK', async () => {
  const h = harness({ autoAck: false });
  const pending = h.request('authorize'); await settle(); await settle();
  const port = h.ports[0], sent = h.outgoing[0];
  let status = await h.request('status'); assert.equal(status.connected, true); assert.equal(status.authorized, false);
  port.onMessage.emit({ type: 'authorization-confirmed', protocol: 2, connectionId: 'f'.repeat(32), requestId: sent.requestId });
  port.onMessage.emit({ type: 'authorization-confirmed', protocol: 2, connectionId: port.id, requestId: 'wrong' });
  status = await h.request('status'); assert.equal(status.authorized, false);
  port.onMessage.emit({ type: 'authorization-confirmed', protocol: 2, connectionId: port.id, requestId: sent.requestId });
  assert.equal((await pending).authorized, true);
});
test('manual reconnect replaces the old host; late old events cannot authorize or revoke the new connection', async () => {
  const h = harness(); await h.request('authorize'); const old = h.ports[0], oldRequest = h.outgoing[0];
  const state = await h.request('authorize'); assert.equal(old.closed, true); assert.equal(h.ports.length, 2); assert.equal(state.instanceId, '22222222');
  old.onMessage.emit({ type: 'reauth-required' }); old.onDisconnect.emit();
  old.onMessage.emit({ type: 'authorization-confirmed', protocol: 2, connectionId: old.id, requestId: oldRequest.requestId });
  await settle(); assert.equal((await h.request('status')).authorized, true); assert.equal(h.saved.authorized, true);
});
test('disconnect clears live status but saved consent reconnects automatically without a new permission request', async () => {
  const h = harness(); await h.request('authorize'); h.ports[0].disconnect();
  assert.equal((await h.request('status')).authorized, false); assert.equal(h.saved.authorized, true);
  h.chrome.alarms.onAlarm.emit({ name: 'reconnect' }); await settle(); await settle(); await settle();
  const state = await h.request('status'); assert.equal(state.authorized, true); assert.equal(h.ports.length, 2); assert.equal(h.reads, 0);
});
test('missing greeting or missing ACK times out with no false success and preserves prior consent', async () => {
  for (const settings of [{ greeting: false }, { autoAck: false }]) {
    const h = harness(settings); const pending = h.request('authorize'); await settle(); await settle();
    h.expire(); const result = await pending;
    assert.equal(result.authorized, false); assert.equal(result.connected, false); assert.match(result.error, /超时|没有确认/); assert.equal(h.reads, 0);
    if (settings.autoAck === false) assert.equal(h.saved.authorized, true);
  }
});
test('old helper greeting produces an explicit reload/update message', async () => {
  const h = harness({ legacy: true }); const state = await h.request('authorize');
  assert.equal(state.authorized, false); assert.equal(state.connected, false); assert.match(state.error, /版本不匹配/); assert.equal(h.reads, 0);
});
