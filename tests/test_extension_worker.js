'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
function event() { const listeners = []; return { addListener: cb => listeners.push(cb), emit: (...args) => listeners.forEach(cb => cb(...args)) }; }
const settle = () => new Promise(resolve => setImmediate(resolve));
function harness({ savedAuthorization = false, autoAck = true, legacy = false, greeting = true, existingAlarm = null } = {}) {
  const saved = { authorized: savedAuthorization }, outgoing = [], ports = [], timers = new Map(), alarmWrites = [];
  const controls = { greeting, autoAck, failConnect: false, needsReauth: false, failPost: false, cookieRead: null, storageWrite: null };
  let allowed = true, reads = 0, timerCounter = 0, clock = 0, attempts = 0;
  const chrome = {
    runtime: { id: 'test-extension', getURL: p => `chrome-extension://test-extension/${p}`, onMessage: event(), onStartup: event(), connectNative() {
      attempts++;
      if (controls.failConnect) throw Error('synthetic transport unavailable');
      const id = String(ports.length + 1).repeat(32);
      const port = { onMessage: event(), onDisconnect: event(), closed: false, id, postMessage(message) {
        if (port.closed || controls.failPost) throw Error('closed');
        outgoing.push(message);
        if (controls.autoAck && message.type === 'authorized') setImmediate(() => port.onMessage.emit({ type: 'authorization-confirmed', protocol: 2, connectionId: id, requestId: message.requestId }));
      }, disconnect() { if (!port.closed) { port.closed = true; port.onDisconnect.emit(); } } };
      ports.push(port);
      if (controls.greeting) setImmediate(() => port.onMessage.emit(legacy ? { type: 'connected' } : { type: 'connected', protocol: 2, connectionId: id, instanceId: String(ports.length).repeat(8), needsReauth: controls.needsReauth }));
      return port;
    } },
    permissions: { contains: async () => allowed, remove: async () => { if (allowed) { allowed = false; chrome.permissions.onRemoved.emit({ origins: ['https://*.youtube.com/*'] }); } }, onRemoved: event() },
    storage: { local: { get: async () => ({ ...saved }), set: async patch => { if (controls.storageWrite) await controls.storageWrite(patch); Object.assign(saved, patch); } } },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    cookies: { getAll: async query => { assert.equal(query.domain, 'youtube.com'); reads++; if (controls.cookieRead) return controls.cookieRead(); return [{ domain: '.youtube.com', name: 'TEST_ONLY', value: `snapshot-${reads}`, session: true, path: '/' }]; } },
    alarms: { get: async () => existingAlarm, create: async (name, settings) => { alarmWrites.push({ name, ...settings }); existingAlarm = { name, ...settings }; }, onAlarm: event() },
  };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../resources/chrome-extension/background.js'), 'utf8'), { chrome, crypto, setTimeout: (cb, delay) => { const id = ++timerCounter; timers.set(id, { cb, delay, due: clock + delay }); return id; }, clearTimeout: id => timers.delete(id) });
  const request = type => new Promise(resolve => chrome.runtime.onMessage.emit({ type }, { id: chrome.runtime.id, url: chrome.runtime.getURL('popup.html') }, resolve));
  const advance = async ms => {
    const end = clock + ms;
    for (;;) {
      const next = [...timers.entries()].filter(([, timer]) => timer.due <= end).sort((a, b) => a[1].due - b[1].due)[0];
      if (!next) break;
      const [id, timer] = next; timers.delete(id); clock = timer.due; timer.cb(); await settle(); await settle();
    }
    clock = end; await settle(); await settle();
  };
  return { chrome, saved, outgoing, ports, request, controls, alarmWrites, advance, expire: () => { for (const { cb } of [...timers.values()]) cb(); }, get attempts() { return attempts; }, get reads() { return reads; }, get delays() { return [...timers.values()].map(timer => timer.delay); }, set allowed(value) { allowed = value; } };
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
  const sentBeforeStaleRequest = h.outgoing.length;
  port.onMessage.emit({ type: 'cookies-request', site: 'youtube', id: 'b'.repeat(32) }); await settle();
  assert.equal(h.reads, 2); assert.equal(h.outgoing.length, sentBeforeStaleRequest); assert.equal(port.closed, true);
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

test('transport loss reconnects after one second without an alarm or reading cookies', async () => {
  const h = harness(); await h.request('authorize'); h.ports[0].disconnect();
  let state = await h.request('status');
  assert.equal(state.authorized, false); assert.equal(state.authorizationGranted, true); assert.equal(state.reconnecting, true);
  await h.advance(999); assert.equal(h.ports.length, 1);
  await h.advance(1); assert.equal(h.ports.length, 2);
  state = await h.request('status'); assert.equal(state.authorized, true); assert.equal(state.reconnecting, false);
  assert.equal(h.reads, 0); assert.deepEqual(h.delays, []);
});

test('unavailable native host backs off to thirty seconds, then resets after successful recovery', async () => {
  const h = harness(); await h.request('authorize'); h.controls.failConnect = true; h.ports[0].disconnect();
  for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
    assert.deepEqual(h.delays, [delay]);
    const previous = h.attempts;
    await h.advance(delay - 1); assert.equal(h.attempts, previous);
    await h.advance(1); assert.equal(h.attempts, previous + 1);
  }
  assert.equal(h.saved.authorized, true); assert.equal(h.reads, 0);
  h.controls.failConnect = false; await h.advance(30000);
  assert.equal((await h.request('status')).authorized, true); assert.deepEqual(h.delays, []);
  h.ports.at(-1).disconnect(); assert.deepEqual(h.delays, [1000]);
});

test('revocation while waiting for a greeting cannot be overwritten by the old authorize operation', async () => {
  const h = harness({ greeting: false });
  const pending = h.request('authorize'); await settle(); await settle();
  const old = h.ports[0];
  assert.equal((await h.request('revoke')).authorizationGranted, false);
  old.onMessage.emit({ type: 'connected', protocol: 2, connectionId: old.id, instanceId: '11111111', needsReauth: false });
  const state = await pending;
  assert.equal(state.authorized, false); assert.equal(state.authorizationGranted, false); assert.equal(h.saved.authorized, false);
  assert.equal(h.outgoing.some(message => message.type === 'authorized'), false);
  await h.advance(120000); h.chrome.alarms.onAlarm.emit({ name: 'reconnect' }); await settle();
  assert.equal(h.attempts, 1); assert.equal(h.reads, 0);
});

test('revocation during ACK wait takes effect even if notifying the disconnected host throws', async () => {
  const h = harness({ autoAck: false });
  const pending = h.request('authorize'); await settle(); await settle();
  const port = h.ports[0], request = h.outgoing.find(message => message.type === 'authorized');
  h.controls.failPost = true;
  await h.request('revoke');
  port.onMessage.emit({ type: 'authorization-confirmed', protocol: 2, connectionId: port.id, requestId: request.requestId });
  const state = await pending;
  assert.equal(state.authorized, false); assert.equal(state.authorizationGranted, false); assert.equal(h.saved.authorized, false);
  await h.advance(120000); assert.equal(h.attempts, 1); assert.deepEqual(h.delays, []);
});

test('removing host permission cancels a pending handshake and automatic recovery', async () => {
  const h = harness({ greeting: false, savedAuthorization: true }); await settle();
  const port = h.ports[0]; h.allowed = false;
  h.chrome.permissions.onRemoved.emit({ origins: ['https://*.youtube.com/*'] }); await settle();
  port.onMessage.emit({ type: 'connected', protocol: 2, connectionId: port.id, instanceId: '11111111' });
  await h.advance(120000);
  const state = await h.request('status'); assert.equal(state.authorized, false); assert.equal(state.authorizationGranted, false);
  assert.equal(h.attempts, 1); assert.equal(h.outgoing.some(message => message.type === 'authorized'), false);
});

test('reauth-required stops recovery and prevents an in-flight cookie result from being sent', async () => {
  const h = harness(); await h.request('authorize'); const port = h.ports[0];
  let finishRead; h.controls.cookieRead = () => new Promise(resolve => { finishRead = resolve; });
  port.onMessage.emit({ type: 'cookies-request', site: 'youtube', id: 'a'.repeat(32) }); await settle();
  assert.equal(h.reads, 1);
  port.onMessage.emit({ type: 'reauth-required' }); await settle();
  finishRead([{ domain: '.youtube.com', name: 'TEST_ONLY', value: 'must-not-send' }]); await settle();
  await h.advance(120000); h.chrome.alarms.onAlarm.emit({ name: 'reconnect' }); await settle();
  const state = await h.request('status'); assert.equal(state.needsReauth, true); assert.equal(state.authorizationGranted, false);
  assert.equal(state.authorized, false); assert.equal(state.reconnecting, false); assert.equal(h.attempts, 1);
  assert.equal(h.outgoing.some(message => message.type === 'cookies'), false);
  // A later explicit user request can acknowledge the app's persisted reauth flag.
  h.controls.needsReauth = true;
  assert.equal((await h.request('authorize')).authorized, true); assert.equal(h.saved.needsReauth, false);
});

test('automatic reconnect must not clear an app reauth requirement', async () => {
  const h = harness(); await h.request('authorize'); h.controls.needsReauth = true; h.ports[0].disconnect();
  const before = h.outgoing.filter(message => message.type === 'authorized').length;
  await h.advance(1000); await h.advance(120000);
  const state = await h.request('status'); assert.equal(state.needsReauth, true); assert.equal(state.authorized, false);
  assert.equal(h.attempts, 2); assert.equal(h.outgoing.filter(message => message.type === 'authorized').length, before);
});

test('manual reconnect supersedes one automatic attempt; duplicate alarms and old callbacks cannot replace it', async () => {
  const h = harness(); await h.request('authorize'); h.controls.greeting = false; h.ports[0].disconnect();
  await h.advance(1000); const automatic = h.ports[1];
  for (let i = 0; i < 3; i++) h.chrome.alarms.onAlarm.emit({ name: 'reconnect' });
  await settle(); assert.equal(h.attempts, 2);
  const pending = h.request('authorize'); await settle();
  const manual = h.ports[2]; assert.equal(automatic.closed, true); assert.equal(h.attempts, 3);
  automatic.onMessage.emit({ type: 'connected', protocol: 2, connectionId: automatic.id, instanceId: '22222222' });
  automatic.onMessage.emit({ type: 'reauth-required' }); automatic.onDisconnect.emit();
  manual.onMessage.emit({ type: 'connected', protocol: 2, connectionId: manual.id, instanceId: '33333333' });
  assert.equal((await pending).instanceId, '33333333');
  await h.advance(120000); assert.equal(h.attempts, 3); assert.equal((await h.request('status')).authorized, true);
});

test('an existing wakeup alarm is retained and protocol mismatch does not retry in a loop', async () => {
  const h = harness({ existingAlarm: { name: 'reconnect', periodInMinutes: 1 }, legacy: true });
  const result = await h.request('authorize'); assert.match(result.error, /版本不匹配/);
  h.chrome.runtime.onStartup.emit(); h.chrome.alarms.onAlarm.emit({ name: 'reconnect' }); await settle(); await h.advance(120000);
  assert.equal(h.alarmWrites.length, 0); assert.equal(h.attempts, 1); assert.deepEqual(h.delays, []);
});

test('a delayed consent write cannot overwrite a later revocation or send authorization', async () => {
  const h = harness(); let finishGrant;
  h.controls.storageWrite = patch => patch.authorized ? new Promise(resolve => { finishGrant = resolve; }) : Promise.resolve();
  const pending = h.request('authorize'); await settle(); await settle();
  assert.equal(typeof finishGrant, 'function');
  const revoked = h.request('revoke'); await settle();
  finishGrant(); await revoked;
  const result = await pending;
  assert.equal(result.authorized, false); assert.equal(result.authorizationGranted, false); assert.equal(h.saved.authorized, false);
  assert.equal(h.outgoing.some(message => message.type === 'authorized'), false);
  await h.advance(120000); assert.equal(h.attempts, 1);
});

test('app revocation removes YouTube permission and stops reconnecting', async () => {
  const h = harness(); await h.request('authorize');
  h.ports[0].onMessage.emit({ type: 'revoked' }); await settle(); await settle();
  assert.equal(await h.chrome.permissions.contains({ origins: ['https://*.youtube.com/*'] }), false);
  const result = await h.request('status'); assert.equal(result.authorizationGranted, false); assert.equal(result.needsReauth, false);
  await h.advance(120000); h.chrome.alarms.onAlarm.emit({ name: 'reconnect' }); await settle();
  assert.equal(h.attempts, 1); assert.equal(result.reconnecting, false);
});
