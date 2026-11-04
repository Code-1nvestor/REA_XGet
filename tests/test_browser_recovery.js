'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { BrowserBridge } = require('../src/main/browser-bridge');
const { encode, decoder } = require('../src/shared/native-protocol');
const { ORIGIN } = require('../src/shared/browser-auth-policy');
const { createDiagnostics, MAX_LOG_BYTES } = require('../src/shared/auth-diagnostics');
const url = 'https://www.youtube.com/watch?v=test';
const tick = () => new Promise(resolve => setImmediate(resolve));

function harness(t, options = {}) {
  const bridge = new BrowserBridge({ directory: '', requestTimeout: 100, reconnectTimeout: 100, ...options });
  bridge.available = true; bridge.token = 'synthetic-only';
  const events = []; bridge.record = event => events.push(event);
  t.after(() => bridge.disconnect());
  function connect() {
    const socket = new EventEmitter(); socket.messages = [];
    socket.write = data => decoder(message => socket.messages.push(message), () => assert.fail('bad frame'))(data);
    socket.destroy = () => { if (!socket.destroyed) { socket.destroyed = true; socket.emit('close'); } };
    bridge.accept(socket);
    socket.emit('data', encode({ type: 'hello', token: bridge.token, origin: ORIGIN }));
    socket.authorize = () => socket.emit('data', encode({ type: 'authorized', protocol: 2, connectionId: socket.messages[0].connectionId, requestId: 'test-only' }));
    socket.reply = () => {
      const request = socket.messages.find(message => message.type === 'cookies-request');
      assert.ok(request);
      socket.emit('data', encode({ type: 'cookies', id: request.id, cookies: [{ domain: '.youtube.com', name: 'TEST_ONLY', value: 'synthetic-only', path: '/', session: true }] }));
    };
    return socket;
  }
  return { bridge, events, connect };
}

test('a request during transport recovery waits for authorization, without prematurely reading cookies', async t => {
  const h = harness(t), pending = h.bridge.requestCookies(url);
  assert.equal(h.bridge.status().recovering, true);
  const socket = h.connect(); await tick();
  assert.equal(socket.messages.some(message => message.type === 'cookies-request'), false);
  socket.authorize(); await tick(); socket.reply();
  assert.match(await pending, /synthetic-only/);
  assert.equal(h.bridge.status().recovering, false);
  assert.ok(h.events.includes('RECOVERY_READY'));
});

test('a dropped previously authorized connection can recover for the next request', async t => {
  const h = harness(t), old = h.connect(); old.authorize(); old.destroy();
  const pending = h.bridge.requestCookies(url);
  const replacement = h.connect(); replacement.authorize(); await tick(); replacement.reply();
  assert.match(await pending, /synthetic-only/);
  assert.ok(h.events.includes('SOCKET_CLOSED'));
});

test('recovery has a deadline and reports transport loss rather than login expiry', async t => {
  const h = harness(t, { reconnectTimeout: 20 });
  h.connect(); // A greeting alone is not authorization.
  await assert.rejects(h.bridge.requestCookies(url), { code: 'BROWSER_EXTENSION_REQUIRED' });
  assert.equal(h.bridge.readyWaiters.size, 0);
  assert.equal(h.bridge.needsReauth, false);
  assert.ok(h.events.includes('RECOVERY_TIMEOUT'));
});

test('explicit invalidation/revocation and app shutdown cancel recovery immediately', async t => {
  for (const action of ['invalidate', 'revoke', 'close']) {
    const h = harness(t), pending = h.bridge.requestCookies(url);
    const rejected = assert.rejects(pending, { code: action === 'close' ? 'BROWSER_EXTENSION_REQUIRED' : 'SESSION_REAUTH_REQUIRED' });
    h.bridge[action](); await rejected;
    assert.equal(h.bridge.readyWaiters.size, 0);
    if (action !== 'close') await assert.rejects(h.bridge.requestCookies(url), { code: 'SESSION_REAUTH_REQUIRED' });
  }
});

test('protocol mismatch cancels a recovery wait with an update error', async t => {
  const h = harness(t), pending = h.bridge.requestCookies(url);
  const rejected = assert.rejects(pending, { code: 'BROWSER_EXTENSION_UPDATE_REQUIRED' });
  const socket = h.connect(); socket.emit('data', encode({ type: 'authorized', protocol: 1 }));
  await rejected; assert.equal(h.bridge.readyWaiters.size, 0);
  assert.ok(h.events.includes('PROTOCOL_MISMATCH'));
});

test('a queued authorization from a revoked connection cannot revive consent', t => {
  const h = harness(t), socket = h.connect(); socket.authorize();
  h.bridge.revoke();
  socket.authorize(); // Simulate a message queued before the extension learns about revocation.
  assert.equal(h.bridge.authorized, false);
  assert.equal(h.bridge.needsReauth, true);
  const fresh = h.connect(); fresh.authorize(); // A later explicit reconnect uses a new connection.
  assert.equal(h.bridge.authorized, true);
});

test('diagnostics retain only fixed reason codes and rotate within a small size bound', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xget-auth-log-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const record = createDiagnostics(directory, 'native');
  record('secret-cookie-value'); record({ event: 'HOST_STARTED', secret: 'never-record' });
  for (let i = 0; i < 1400; i++) record('HOST_STARTED', { cookie: 'never-record' });
  const files = fs.readdirSync(directory);
  assert.deepEqual(files.sort(), ['native-events.jsonl', 'native-events.previous.jsonl']);
  for (const file of files) {
    assert.ok(fs.statSync(path.join(directory, file)).size <= MAX_LOG_BYTES);
    for (const line of fs.readFileSync(path.join(directory, file), 'utf8').trim().split('\n')) {
      const item = JSON.parse(line);
      assert.deepEqual(Object.keys(item), ['at', 'pid', 'event']);
      assert.equal(item.event, 'HOST_STARTED'); assert.equal(typeof item.pid, 'number');
    }
  }
  const empty = createDiagnostics(directory, 'secret-source'); empty('HOST_STARTED');
  assert.equal(fs.readdirSync(directory).length, 2);
});
