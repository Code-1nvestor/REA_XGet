'use strict';
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { encode, decoder } = require('../shared/native-protocol');
const { HOST, EXTENSION_ID, ORIGIN, supportedUrl, cookieText, authError } = require('../shared/browser-auth-policy');
const { createDiagnostics } = require('../shared/auth-diagnostics');

class BrowserBridge {
  constructor({ directory, nodePath, sourceRoot, onRevoke = () => {}, requestTimeout = 15000, reconnectTimeout = 8000 }) {
    Object.assign(this, { directory, nodePath, sourceRoot, onRevoke, requestTimeout, reconnectTimeout });
    this.pending = new Map();
    this.readyWaiters = new Set();
    this.sockets = new Set();
    this.invalidatedSockets = new WeakMap();
    this.client = null;
    this.authorized = false;
    this.needsReauth = false;
    this.available = false;
    this.instanceId = crypto.randomBytes(4).toString('hex');
    this.protocolMismatch = false;
    this.record = createDiagnostics(directory, 'bridge');
  }
  async start() {
    fs.mkdirSync(this.directory, { recursive: true });
    this.needsReauth = fs.existsSync(path.join(this.directory, 'reauth-required.flag'));
    this.pipe = `\\\\.\\pipe\\xget-auth-${crypto.randomBytes(16).toString('hex')}`;
    this.token = crypto.randomBytes(32).toString('hex');
    this.server = net.createServer(socket => this.accept(socket));
    try {
      await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(this.pipe, resolve); });
      fs.writeFileSync(path.join(this.directory, 'endpoint.json'), JSON.stringify({ pipe: this.pipe, token: this.token }), { mode: 0o600 });
    } catch (error) {
      this.record('BRIDGE_START_FAILED'); this.server.close(); throw error;
    }
    this.server.on('error', () => { this.record('SERVER_ERROR'); this.available = false; this.disconnect(); });
    this.available = true;
    this.record('BRIDGE_STARTED');
  }
  accept(socket) {
    if (this.sockets.size >= 8) { this.record('CONNECTION_LIMIT'); socket.destroy(); return; }
    this.sockets.add(socket);
    let verified = false;
    const connectionId = crypto.randomBytes(16).toString('hex');
    const timer = setTimeout(() => { this.record('HANDSHAKE_TIMEOUT'); socket.destroy(); }, 5000);
    socket.on('error', () => this.record('SOCKET_ERROR'));
    socket.on('close', () => {
      clearTimeout(timer); this.sockets.delete(socket);
      if (this.client === socket) { this.record('SOCKET_CLOSED'); this.client = null; this.authorized = false; this.protocolMismatch = false; this.rejectPending('BROWSER_EXTENSION_REQUIRED'); }
    });
    socket.on('data', decoder(message => {
      if (!verified) {
        if (message.type !== 'hello' || message.token !== this.token || message.origin !== ORIGIN) { this.record('HELLO_REJECTED'); socket.destroy(); return; }
        if (this.client && this.client !== socket) {
          // Chrome may launch the replacement before the previous native host has closed.
          const previous = this.client;
          this.record('CONNECTION_REPLACED');
          this.client = null; this.authorized = false;
          this.rejectPending('BROWSER_EXTENSION_REQUIRED');
          previous.destroy();
        }
        verified = true; clearTimeout(timer); this.client = socket; this.protocolMismatch = false;
        this.record('CONNECTED');
        socket.write(encode({ type: 'connected', protocol: 2, connectionId, instanceId: this.instanceId, needsReauth: this.needsReauth }));
        return;
      }
      if (this.client !== socket) { socket.destroy(); return; }
      if (message.type === 'authorized') {
        // An authorization queued before revocation must not undo it. Explicit reauthorization
        // always opens a fresh native connection, with a new connectionId.
        if (this.invalidatedSockets.has(socket)) {
          socket.write(encode({ type: this.invalidatedSockets.get(socket) })); return;
        }
        if (message.protocol !== 2 || message.connectionId !== connectionId || typeof message.requestId !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(message.requestId)) {
          this.authorized = false; this.protocolMismatch = true;
          this.record('PROTOCOL_MISMATCH'); this.finishReadyWaiters('BROWSER_EXTENSION_UPDATE_REQUIRED');
          socket.write(encode({ type: 'protocol-error', protocol: 2 })); return;
        }
        this.authorized = true; this.needsReauth = false; this.protocolMismatch = false;
        this.rememberReauth(false);
        socket.write(encode({ type: 'authorization-confirmed', protocol: 2, connectionId, requestId: message.requestId }));
        this.record('AUTHORIZED'); this.finishReadyWaiters();
        return;
      }
      if (message.type === 'revoked') { this.revoke(); return; }
      if (message.type !== 'cookies' || typeof message.id !== 'string') return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id); clearTimeout(pending.timer);
      if (!this.authorized) { pending.reject(authError('SESSION_REAUTH_REQUIRED')); return; }
      if (message.error) { this.invalidate(); pending.reject(authError('SESSION_REAUTH_REQUIRED')); return; }
      try { pending.resolve(cookieText(message.cookies)); }
      catch (error) { if (error.code === 'SESSION_REAUTH_REQUIRED') this.invalidate(); pending.reject(error); }
    }, () => { this.record('INVALID_FRAME'); socket.destroy(); }));
  }
  status() {
    return { available: this.available, connected: !!this.client, authorized: this.authorized, recovering: this.readyWaiters.size > 0, needsReauth: this.needsReauth, protocolMismatch: this.protocolMismatch, instanceId: this.instanceId, extensionId: EXTENSION_ID };
  }
  waitForAuthorization(deadline) {
    if (!this.available || Date.now() >= deadline) return Promise.reject(authError('BROWSER_EXTENSION_REQUIRED'));
    // This waits for the extension's existing consent handshake; it never grants consent itself.
    this.record('RECOVERY_WAIT');
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject };
      waiter.timer = setTimeout(() => {
        this.readyWaiters.delete(waiter); this.record('RECOVERY_TIMEOUT');
        reject(authError('BROWSER_EXTENSION_REQUIRED'));
      }, Math.max(0, deadline - Date.now()));
      this.readyWaiters.add(waiter);
    });
  }
  finishReadyWaiters(code) {
    if (!code && this.readyWaiters.size) this.record('RECOVERY_READY');
    for (const waiter of this.readyWaiters) {
      clearTimeout(waiter.timer);
      code ? waiter.reject(authError(code)) : waiter.resolve();
    }
    this.readyWaiters.clear();
  }
  requestCookies(url, recoveryDeadline = Date.now() + this.reconnectTimeout) {
    if (!supportedUrl(url)) return Promise.reject(authError('BROWSER_SITE_UNSUPPORTED'));
    if (this.protocolMismatch) return Promise.reject(authError('BROWSER_EXTENSION_UPDATE_REQUIRED'));
    if (this.needsReauth) return Promise.reject(authError('SESSION_REAUTH_REQUIRED'));
    if (!this.client || !this.authorized) {
      return this.waitForAuthorization(recoveryDeadline).then(() => this.requestCookies(url, recoveryDeadline));
    }
    return new Promise((resolve, reject) => {
      const id = crypto.randomBytes(16).toString('hex');
      const timer = setTimeout(() => { this.pending.delete(id); this.record('COOKIE_TIMEOUT'); reject(authError('BROWSER_EXTENSION_TIMEOUT')); }, this.requestTimeout);
      this.pending.set(id, { resolve, reject, timer });
      this.client.write(encode({ type: 'cookies-request', id, site: 'youtube' }));
    });
  }
  rejectPending(code) {
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(authError(code)); }
    this.pending.clear();
  }
  rememberReauth(required) {
    if (!path.isAbsolute(this.directory)) return;
    // An empty marker retains an offline revocation across app restarts, without login data.
    const target = path.join(this.directory, 'reauth-required.flag');
    try {
      if (required) fs.writeFileSync(target, '', { mode: 0o600 });
      else if (fs.existsSync(target)) fs.unlinkSync(target);
    } catch { this.record('STATE_WRITE_FAILED'); }
  }
  invalidate(notify = true) {
    this.record('REAUTH_REQUIRED');
    this.needsReauth = true; this.authorized = false;
    if (this.client) this.invalidatedSockets.set(this.client, notify ? 'reauth-required' : 'revoked');
    this.rememberReauth(true);
    this.rejectPending('SESSION_REAUTH_REQUIRED');
    this.finishReadyWaiters('SESSION_REAUTH_REQUIRED');
    if (notify) this.client?.write(encode({ type: 'reauth-required' }));
  }
  revoke() {
    this.record('REVOKED');
    this.invalidate(false); this.client?.write(encode({ type: 'revoked' })); this.onRevoke();
  }
  disconnect() {
    this.rejectPending('BROWSER_EXTENSION_REQUIRED');
    this.finishReadyWaiters('BROWSER_EXTENSION_REQUIRED');
    for (const socket of this.sockets) socket.destroy();
    this.client = null; this.authorized = false; this.protocolMismatch = false;
  }
  close() {
    if (this.available) this.record('BRIDGE_CLOSED');
    this.available = false; this.disconnect(); this.server?.close();
    // Do not remove another instance's endpoint.
    try {
      const target = path.join(this.directory, 'endpoint.json');
      if (JSON.parse(fs.readFileSync(target, 'utf8')).token === this.token) fs.unlinkSync(target);
    } catch { /* Already absent. */ }
  }
  writeHostFiles() {
    if (!this.available || process.platform !== 'win32') throw authError('BROWSER_SETUP_FAILED');
    // Fixed bundled files and fixed per-user registration; no renderer-supplied paths or origins.
    for (const [source, name] of [['native/browser-host.js', 'browser-host.js'], ['shared/native-protocol.js', 'native-protocol.js'], ['shared/browser-auth-policy.js', 'browser-auth-policy.js'], ['shared/auth-diagnostics.js', 'auth-diagnostics.js']]) {
      fs.copyFileSync(path.join(this.sourceRoot, source), path.join(this.directory, name));
    }
    if (/[\r\n%"!]/.test(this.nodePath + this.directory)) throw authError('BROWSER_SETUP_FAILED');
    const wrapper = path.join(this.directory, 'host.cmd');
    fs.writeFileSync(wrapper, `@echo off\r\nchcp 65001 >nul\r\nset NODE_OPTIONS=\r\nset NODE_PATH=\r\n"${this.nodePath}" "${path.join(this.directory, 'browser-host.js')}" %*\r\n`, 'utf8');
    const manifest = path.join(this.directory, 'native-host.json');
    fs.writeFileSync(manifest, JSON.stringify({ name: HOST, description: 'XGet YouTube browser authorization', path: wrapper, type: 'stdio', allowed_origins: [ORIGIN] }, null, 2));
    return { manifest, wrapper };
  }
  async install() {
    const { manifest } = this.writeHostFiles();
    await new Promise((resolve, reject) => execFile('reg.exe', ['add', `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST}`, '/ve', '/t', 'REG_SZ', '/d', manifest, '/f'], { windowsHide: true, timeout: 10000 }, error => error ? reject(authError('BROWSER_SETUP_FAILED')) : resolve()));
    return { success: true };
  }
}
module.exports = { BrowserBridge };
