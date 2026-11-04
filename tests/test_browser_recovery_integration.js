'use strict';
// Offline transport integration: real helper/stdio/named pipe, synthetic Chrome API and cookies.
// This never registers a native host, opens Chrome or reads a user's browser profile.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { BrowserBridge } = require('../src/main/browser-bridge');
const { encode, decoder, MAX_BYTES } = require('../src/shared/native-protocol');
const { ORIGIN } = require('../src/shared/browser-auth-policy');
const root = path.resolve(__dirname, '..');
const url = 'https://www.youtube.com/watch?v=offline-recovery-test';
const syntheticCookie = { domain: '.youtube.com', path: '/', name: 'TEST_ONLY', value: 'synthetic-recovery-value', secure: true, httpOnly: true, session: true };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function event() {
  const listeners = [];
  return { addListener: listener => listeners.push(listener), emit: (...args) => listeners.forEach(listener => listener(...args)) };
}
async function waitFor(predicate, message, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(10);
  }
  assert.fail(message);
}
async function fixture(t) {
  const base = path.join(root, '.tmp_test');
  fs.mkdirSync(base, { recursive: true });
  const directory = fs.mkdtempSync(path.join(base, 'browser-recovery-offline-'));
  const children = [], bridges = [], cleanup = [];
  t.after(async () => {
    for (const stop of cleanup) stop();
    for (const bridge of bridges) bridge.close();
    await Promise.all(children.map(child => {
      if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
      return new Promise(resolve => { child.once('close', resolve); child.kill(); });
    }));
    // Only this fixture's mkdtemp directory is removed; no real profile is involved.
    fs.rmSync(directory, { recursive: true, force: true });
  });
  async function startBridge() {
    const bridge = new BrowserBridge({ directory, nodePath: process.execPath, sourceRoot: path.join(root, 'src'), requestTimeout: 1500 });
    bridges.push(bridge);
    await bridge.start();
    bridge.writeHostFiles();
    return bridge;
  }
  function startHost() {
    const child = spawn(process.execPath, [path.join(directory, 'browser-host.js'), ORIGIN], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    children.push(child);
    child.stdin.on('error', () => {}); // A killed helper may race a queued extension write.
    child.stderr.resume(); // Never echo raw process diagnostics into test reports.
    return child;
  }
  return { directory, children, cleanup, startBridge, startHost };
}
function extensionHarness(f) {
  const saved = { authorized: false }, ports = [], timers = new Set(), alarms = new Map();
  let allowed = true, reads = 0, stopped = false, invalidOutput = false;
  const chrome = {
    runtime: {
      id: 'offline-recovery-extension', getURL: value => `chrome-extension://offline-recovery-extension/${value}`,
      onMessage: event(), onStartup: event(),
      connectNative() {
        assert.equal(stopped, false, 'extension must not reconnect after fixture shutdown');
        const child = f.startHost();
        const port = {
          child, closed: false, onMessage: event(), onDisconnect: event(),
          postMessage(message) {
            if (port.closed) throw new Error('Synthetic closed native port');
            child.stdin.write(encode(message));
          },
          disconnect() {
            if (port.closed) return;
            port.closed = true;
            child.stdin.end();
            port.onDisconnect.emit();
          },
        };
        ports.push(port);
        child.stdout.on('data', decoder(message => {
          if (!port.closed) port.onMessage.emit(message);
        }, () => { invalidOutput = true; port.disconnect(); }));
        child.on('error', () => port.disconnect());
        child.on('close', () => {
          if (port.closed) return;
          port.closed = true;
          port.onDisconnect.emit();
        });
        return port;
      },
    },
    permissions: {
      contains: async () => allowed,
      remove: async () => {
        if (allowed) { allowed = false; chrome.permissions.onRemoved.emit({ origins: ['https://*.youtube.com/*'] }); }
        return true;
      },
      onRemoved: event(),
    },
    storage: { local: { get: async () => ({ ...saved }), set: async patch => Object.assign(saved, patch) } },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    cookies: { getAll: async query => { assert.equal(query.domain, 'youtube.com'); reads++; return [{ ...syntheticCookie }]; } },
    alarms: { get: async name => alarms.get(name), create: (name, options) => alarms.set(name, options), onAlarm: event() },
  };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'resources/chrome-extension/background.js'), 'utf8'), {
    chrome, crypto,
    setTimeout(callback, ms) {
      // Accelerate retry backoff only; retain the real 6s handshake deadline for subprocess startup.
      const timer = setTimeout(() => { timers.delete(timer); if (!stopped) callback(); }, ms === 6000 ? ms : Math.min(ms, 100));
      timers.add(timer); return timer;
    },
    clearTimeout(timer) { timers.delete(timer); clearTimeout(timer); },
  });
  f.cleanup.push(() => {
    stopped = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    for (const port of ports) port.disconnect();
  });
  const request = type => new Promise(resolve => chrome.runtime.onMessage.emit({ type }, { id: chrome.runtime.id, url: chrome.runtime.getURL('popup.html') }, resolve));
  return { chrome, saved, ports, request, get allowed() { return allowed; }, get reads() { return reads; }, get invalidOutput() { return invalidOutput; } };
}

test('real native transport recovers a killed helper and app restart without another authorization; revoke stops reconnect', { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
  const f = await fixture(t);
  let bridge = await f.startBridge();
  const h = extensionHarness(f);
  assert.equal((await h.request('authorize')).authorized, true);
  assert.match(await bridge.requestCookies(url), /synthetic-recovery-value/);
  const initialInstance = bridge.instanceId;

  const firstHost = h.ports.at(-1);
  firstHost.child.kill();
  await waitFor(() => h.ports.length > 1 && bridge.authorized, 'killed native helper did not reconnect automatically without an alarm or manual authorization');
  assert.equal(h.saved.authorized, true);
  assert.match(await bridge.requestCookies(url), /synthetic-recovery-value/);

  const restartHost = h.ports.at(-1);
  bridge.close();
  await waitFor(() => restartHost.closed, 'extension did not observe app pipe closure');
  bridge = await f.startBridge();
  assert.notEqual(bridge.instanceId, initialInstance);
  await waitFor(() => bridge.authorized, 'extension did not reconnect to the restarted app endpoint');
  assert.equal((await h.request('status')).instanceId, bridge.instanceId);
  assert.match(await bridge.requestCookies(url), /synthetic-recovery-value/);

  assert.equal((await h.request('revoke')).authorized, false);
  await waitFor(() => bridge.needsReauth || !bridge.client, 'revocation did not invalidate live authorization');
  const startsAfterRevoke = h.ports.length, readsAfterRevoke = h.reads;
  h.chrome.alarms.onAlarm.emit({ name: 'reconnect' });
  h.chrome.runtime.onStartup.emit();
  await delay(400);
  assert.equal(h.ports.length, startsAfterRevoke, 'revoked consent must never automatically launch another helper');
  assert.equal(h.reads, readsAfterRevoke);
  assert.equal(h.saved.authorized, false);
  assert.equal(h.invalidOutput, false, 'native stdout must contain framed protocol only');
  const diagnostics = fs.readFileSync(path.join(f.directory, 'native-events.jsonl'), 'utf8');
  assert.ok(diagnostics.includes('PIPE_CLOSED'));
  assert.equal(diagnostics.includes(syntheticCookie.value), false);
  assert.equal(diagnostics.includes(bridge.token), false);
});

test('application-side revoke clears extension consent and permission without an automatic reconnect', { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
  const f = await fixture(t);
  const bridge = await f.startBridge();
  const h = extensionHarness(f);
  assert.equal((await h.request('authorize')).authorized, true);
  bridge.revoke();
  await waitFor(() => !h.saved.authorized && !h.allowed, 'application revoke did not clear extension consent and YouTube permission');
  const starts = h.ports.length;
  h.chrome.alarms.onAlarm.emit({ name: 'reconnect' });
  await delay(400);
  assert.equal(h.ports.length, starts);
  assert.equal((await h.request('status')).authorized, false);
  const retry = await h.request('authorize');
  assert.match(retry.error, /需要允许/);
  assert.equal(h.ports.length, starts, 'missing permission must not open a helper');
  assert.equal(h.reads, 0);
});

test('revoke while the helper is disconnected survives app restart and cannot silently restore consent', { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
  const f = await fixture(t);
  let bridge = await f.startBridge();
  const h = extensionHarness(f);
  assert.equal((await h.request('authorize')).authorized, true);
  const disconnected = h.ports.at(-1);
  disconnected.child.kill();
  await waitFor(() => disconnected.closed && !bridge.client, 'helper did not disconnect before revocation');
  // No live transport can deliver the revoke message to the extension at this point.
  assert.equal(h.saved.authorized, true);
  bridge.revoke();
  bridge.close();
  bridge = await f.startBridge();
  await waitFor(() => !h.saved.authorized, 'app restart lost offline revocation and allowed extension consent to survive');
  assert.equal(bridge.authorized, false);
  assert.equal(bridge.needsReauth, true);
  const starts = h.ports.length;
  h.chrome.alarms.onAlarm.emit({ name: 'reconnect' });
  await delay(400);
  assert.equal(h.ports.length, starts);
  assert.equal((await h.request('status')).authorized, false);
  assert.equal(h.reads, 0);
});

test('real native helper records fixed exit reasons for stdin end, malformed frame and missing or invalid endpoint', { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
  const f = await fixture(t);
  const bridge = await f.startBridge();
  async function connectedHost() {
    const child = f.startHost();
    let connected = false;
    child.stdout.on('data', decoder(message => { if (message.type === 'connected') connected = true; }, () => assert.fail('non-protocol native output')));
    await waitFor(() => connected, 'helper did not connect');
    return child;
  }
  const ended = await connectedHost();
  ended.stdin.end();
  await waitFor(() => ended.exitCode !== null, 'helper ignored stdin end');
  const malformed = await connectedHost();
  const oversized = Buffer.alloc(4); oversized.writeUInt32LE(MAX_BYTES + 1);
  malformed.stdin.write(oversized);
  await waitFor(() => malformed.exitCode !== null, 'helper did not stop after invalid frame');
  bridge.close();
  const unavailable = f.startHost();
  unavailable.stdout.resume();
  await waitFor(() => unavailable.exitCode !== null, 'missing endpoint did not stop helper');
  assert.equal(unavailable.exitCode, 1);
  fs.writeFileSync(path.join(f.directory, 'endpoint.json'), '{"token":"synthetic-endpoint-value","pipe":42}');
  const invalid = f.startHost();
  invalid.stdout.resume();
  await waitFor(() => invalid.exitCode !== null, 'invalid endpoint did not stop helper');
  assert.equal(invalid.exitCode, 1);
  const events = fs.readFileSync(path.join(f.directory, 'native-events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  for (const reason of ['STDIN_ENDED', 'INVALID_STDIN_FRAME', 'ENDPOINT_UNAVAILABLE', 'ENDPOINT_INVALID']) assert.equal(events.filter(row => row.event === reason).length, 1, `missing or duplicated ${reason}`);
  assert.equal(JSON.stringify(events).includes(bridge.token), false);
  assert.equal(JSON.stringify(events).includes('synthetic-endpoint-value'), false);
});
