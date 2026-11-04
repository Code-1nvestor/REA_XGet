'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { once, EventEmitter } = require('events');
const { encode, decoder, MAX_BYTES } = require('../src/shared/native-protocol');
const { cookieText, supportedUrl, EXTENSION_ID, ORIGIN } = require('../src/shared/browser-auth-policy');
const { BrowserBridge } = require('../src/main/browser-bridge');
const ytdlp = require('../src/main/ytdlp');
const root = path.resolve(__dirname, '..');
const url = 'https://www.youtube.com/watch?v=test';
const cookie = { domain: '.youtube.com', path: '/', name: 'TEST_ONLY', value: 'not-a-real-credential', secure: true, httpOnly: true, session: true };
const config = { useCookies: true, cookieBrowser: 'chrome', cookieSource: 'extension' };
const tools = { node: process.execPath, ytDlp: process.execPath, ffmpeg: process.execPath };
const tick = () => new Promise(resolve => setImmediate(resolve));

test('native frames handle arbitrary splits, several messages, malformed JSON and oversized length', () => {
  const frames = Buffer.concat([encode({ type: 'a' }), encode({ type: 'b' })]);
  for (let split = 1; split < frames.length; split++) {
    const found = []; const feed = decoder(m => found.push(m), () => assert.fail('valid frame rejected'));
    feed(frames.subarray(0, split)); feed(frames.subarray(split));
    assert.deepEqual(found, [{ type: 'a' }, { type: 'b' }]);
  }
  let errors = 0;
  const oversized = Buffer.alloc(4); oversized.writeUInt32LE(MAX_BYTES + 1);
  const feed = decoder(() => assert.fail('invalid frame accepted'), () => errors++);
  feed(oversized); feed(encode({ type: 'ignored' })); assert.equal(errors, 1);
  const bad = Buffer.from([1, 0, 0, 0, 123]);
  decoder(() => assert.fail(), () => errors++)(bad); assert.equal(errors, 2);
});

test('extension identity is pinned to the packaged public key and permissions stay YouTube-only', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'resources/chrome-extension/manifest.json')));
  const id = crypto.createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32).replace(/[0-9a-f]/g, c => String.fromCharCode(97 + parseInt(c, 16)));
  assert.equal(id, EXTENSION_ID);
  assert.deepEqual(manifest.optional_host_permissions, ['https://*.youtube.com/*']);
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.content_scripts, undefined);
});

test('site and Cookie validation reject lookalikes, unrelated domains, injection and expired-only sessions', () => {
  for (const value of [url, 'https://youtu.be/test', 'https://m.youtube.com/watch?v=test']) assert.equal(supportedUrl(value), true);
  for (const value of ['https://youtube.com.evil.test/', 'https://notyoutube.com/', 'file:///test', 'https://user:pass@youtube.com/', 'https://google.com/']) assert.equal(supportedUrl(value), false);
  assert.match(cookieText([cookie]), /#HttpOnly_\.youtube.com\tTRUE\t\/\tTRUE\t0\tTEST_ONLY/);
  for (const c of [{ ...cookie, domain: '.google.com' }, { ...cookie, value: 'a\nb' }, { ...cookie, name: 'a\tb' }]) assert.throws(() => cookieText([c]), { code: 'BROWSER_AUTH_INVALID' });
  assert.throws(() => cookieText([{ ...cookie, session: false, expirationDate: 1 }]), { code: 'SESSION_REAUTH_REQUIRED' });
  assert.throws(() => cookieText([{ ...cookie, partitionKey: {} }]), { code: 'SESSION_REAUTH_REQUIRED' });
});

test('parse obtains a fresh Cookie file, never touches the Chrome database, cleans success and errors', async () => {
  let requests = 0, calls = 0;
  for (const fail of [false, true]) {
    let target;
    const result = await ytdlp.parse(url, config, tools, {
      cookieProvider: async requested => { assert.equal(requested, url); requests++; return cookieText([cookie]); },
      execFile(exe, args, options, callback) {
        calls++; assert.equal(args.includes('--cookies-from-browser'), false);
        target = args[args.indexOf('--cookies') + 1];
        assert.match(fs.readFileSync(target, 'utf8'), /not-a-real-credential/);
        callback(fail ? new Error('Sign in to confirm you are not a bot SECRET') : null, JSON.stringify({ title: 'Test', formats: [] }), '');
      },
    });
    assert.equal(fs.existsSync(target), false);
    assert.equal(result.success, !fail);
    if (fail) { assert.equal(result.code, 'SESSION_REAUTH_REQUIRED'); assert.match(result.action, /保持 Chrome 打开/); assert.equal(JSON.stringify(result).includes('SECRET'), false); }
  }
  assert.equal(requests, 2); assert.equal(calls, 2);
  const missing = await ytdlp.parse(url, config, tools, { execFile() { assert.fail('must not spawn without authorization'); } });
  assert.equal(missing.code, 'BROWSER_EXTENSION_REQUIRED');
});

test('disabled Cookie and privacy mode never request extension credentials', async () => {
  for (const change of [{ useCookies: false }, { privacyMode: true }]) {
    const result = await ytdlp.parse(url, { ...config, ...change }, tools, {
      cookieProvider() { assert.fail('must not access browser'); },
      execFile(exe, args, options, callback) { assert.equal(args.includes('--cookies'), false); assert.equal(args.includes('--cookies-from-browser'), false); callback(null, '{"title":"Test"}', ''); },
    });
    assert.equal(result.success, true);
  }
});

test('normal application quit cleanup removes outstanding invocation Cookie files', () => {
  const first = ytdlp.createContext(), second = ytdlp.createContext();
  const paths = [first.writeCookies(cookieText([cookie])), second.writeCookies(cookieText([cookie]))];
  assert.ok(paths.every(p => fs.existsSync(p)));
  ytdlp.cleanupAllContexts(); assert.ok(paths.every(p => !fs.existsSync(p)));
  first.cleanup(); second.cleanup(); // Late subprocess close remains harmless.
});

test('real native host and named pipe: origin guard, authorization, fresh requests, reauth, disconnect and timeout', { timeout: 15000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xget bridge test-'));
  let revoked = 0;
  const bridge = new BrowserBridge({ directory, nodePath: process.execPath, sourceRoot: path.join(root, 'src'), requestTimeout: 100, onRevoke: () => revoked++ });
  const children = [];
  t.after(async () => {
    bridge.close();
    await Promise.all(children.map(child => new Promise(resolve => { if (child.exitCode !== null) return resolve(); child.once('exit', resolve); child.kill(); })));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  await bridge.start();
  const { wrapper } = bridge.writeHostFiles(); // Exercise the same CMD launcher Chrome uses, without registering HKCU.
  const wrong = spawn(process.execPath, [path.join(directory, 'browser-host.js'), 'chrome-extension://wrong/'], { windowsHide: true }); children.push(wrong);
  assert.equal((await once(wrong, 'exit'))[0], 1);
  const outsider = net.connect(bridge.pipe); outsider.on('error', () => {});
  await once(outsider, 'connect'); outsider.write(encode({ type: 'hello', token: 'wrong', origin: ORIGIN })); await once(outsider, 'close');
  assert.equal(bridge.status().connected, false);
  const launchHost = () => {
    const result = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `""${wrapper}" "${ORIGIN}""`], { windowsHide: true, windowsVerbatimArguments: true });
    children.push(result); return result;
  };
  let child = launchHost();
  let mode = 'reply', requests = 0;
  let connectionId;
  let connectedResolve; const connected = new Promise(resolve => { connectedResolve = resolve; });
  let acknowledged = 0;
  const attachHost = child => child.stdout.on('data', decoder(message => {
    if (message.type === 'connected') {
      assert.equal(message.protocol, 2); assert.equal(message.instanceId, bridge.status().instanceId);
      connectionId = message.connectionId;
      child.stdin.write(encode({ type: 'authorized' })); // Old extensions must not be treated as authorized.
    }
    if (message.type === 'protocol-error') {
      assert.equal(bridge.status().authorized, false); assert.equal(bridge.status().protocolMismatch, true);
      child.stdin.write(encode({ type: 'authorized', protocol: 2, connectionId, requestId: 'test-request' }));
    }
    if (message.type === 'authorization-confirmed') {
      assert.equal(message.connectionId, connectionId); assert.equal(message.requestId, 'test-request');
      acknowledged++; connectedResolve();
    }
    if (message.type === 'cookies-request') {
      requests++;
      if (mode === 'reply') child.stdin.write(encode({ type: 'cookies', id: message.id, cookies: [{ ...cookie, value: 'version-' + requests }] }));
      if (mode === 'fail') child.stdin.write(encode({ type: 'cookies', id: message.id, error: 'REAUTH_REQUIRED' }));
    }
  }, () => assert.fail('host emitted invalid data')));
  attachHost(child);
  await connected;
  for (let i = 0; !bridge.authorized && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.match(await bridge.requestCookies(url), /version-1/);
  assert.match(await bridge.requestCookies(url), /version-2/);
  await assert.rejects(bridge.requestCookies('https://example.com/'), { code: 'BROWSER_SITE_UNSUPPORTED' });
  mode = 'fail'; await assert.rejects(bridge.requestCookies(url), { code: 'SESSION_REAUTH_REQUIRED' });
  assert.equal(bridge.status().needsReauth, true);
  await assert.rejects(bridge.requestCookies(url), { code: 'SESSION_REAUTH_REQUIRED' });
  child.stdin.end();
  child = launchHost(); attachHost(child); // Explicit reauthorization replaces the invalidated connection.
  for (let i = 0; !bridge.authorized && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 5));
  mode = 'silent'; await assert.rejects(bridge.requestCookies(url), { code: 'BROWSER_EXTENSION_TIMEOUT' });
  const pending = bridge.requestCookies(url);
  const rejected = assert.rejects(pending, { code: 'SESSION_REAUTH_REQUIRED' });
  bridge.revoke(); await rejected; assert.equal(revoked, 1);
  assert.equal(JSON.stringify(bridge.status()).includes('token'), false);
  bridge.close(); await tick();
  assert.equal(acknowledged, 2);
});

test('replacement connection is accepted before old close; late old messages cannot alter new authorization', async () => {
  const bridge = new BrowserBridge({ directory: '', requestTimeout: 100 });
  bridge.token = 'test-only';
  function socket() {
    const result = new EventEmitter(); result.messages = [];
    result.write = data => decoder(message => result.messages.push(message), () => assert.fail('bad frame'))(data);
    result.destroy = () => { result.destroyed = true; }; // Hold close to reproduce queued old events.
    bridge.accept(result); result.emit('data', encode({ type: 'hello', token: 'test-only', origin: ORIGIN }));
    return result;
  }
  const old = socket(); const oldId = old.messages[0].connectionId;
  old.emit('data', encode({ type: 'authorized', protocol: 2, connectionId: oldId, requestId: 'old' }));
  assert.equal(bridge.authorized, true);
  const pending = assert.rejects(bridge.requestCookies(url), { code: 'BROWSER_EXTENSION_REQUIRED' });
  const next = socket(); assert.equal(old.destroyed, true); assert.equal(next.messages[0].type, 'connected');
  await pending; assert.equal(bridge.authorized, false);
  old.emit('data', encode({ type: 'authorized', protocol: 2, connectionId: oldId, requestId: 'late' }));
  old.emit('data', encode({ type: 'revoked' })); old.emit('close');
  assert.equal(bridge.authorized, false); assert.equal(bridge.needsReauth, false); assert.equal(bridge.client, next);
  next.emit('data', encode({ type: 'authorized', protocol: 2, connectionId: next.messages[0].connectionId, requestId: 'new' }));
  assert.equal(bridge.authorized, true);
  next.emit('close'); bridge.disconnect();
});
