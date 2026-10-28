'use strict';
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { encode, decoder } = require('../shared/native-protocol');
const { HOST, EXTENSION_ID, ORIGIN, supportedUrl, cookieText, authError } = require('../shared/browser-auth-policy');

class BrowserBridge {
  constructor({ directory, nodePath, sourceRoot, onRevoke = () => {}, requestTimeout = 15000 }) {
    Object.assign(this, { directory, nodePath, sourceRoot, onRevoke, requestTimeout });
    this.pending = new Map();
    this.sockets = new Set();
    this.client = null;
    this.authorized = false;
    this.needsReauth = false;
    this.available = false;
  }
  async start() {
    fs.mkdirSync(this.directory, { recursive: true });
    this.pipe = `\\\\.\\pipe\\xget-auth-${crypto.randomBytes(16).toString('hex')}`;
    this.token = crypto.randomBytes(32).toString('hex');
    this.server = net.createServer(socket => this.accept(socket));
    await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(this.pipe, resolve); });
    this.server.on('error', () => { this.available = false; this.disconnect(); });
    fs.writeFileSync(path.join(this.directory, 'endpoint.json'), JSON.stringify({ pipe: this.pipe, token: this.token }), { mode: 0o600 });
    this.available = true;
  }
  accept(socket) {
    if (this.sockets.size >= 8) { socket.destroy(); return; }
    this.sockets.add(socket);
    let verified = false;
    const timer = setTimeout(() => socket.destroy(), 5000);
    socket.on('error', () => {});
    socket.on('close', () => {
      clearTimeout(timer); this.sockets.delete(socket);
      if (this.client === socket) { this.client = null; this.authorized = false; this.rejectPending('BROWSER_EXTENSION_REQUIRED'); }
    });
    socket.on('data', decoder(message => {
      if (!verified) {
        if (message.type !== 'hello' || message.token !== this.token || message.origin !== ORIGIN || this.client) { socket.destroy(); return; }
        verified = true; clearTimeout(timer); this.client = socket;
        socket.write(encode({ type: this.needsReauth ? 'reauth-required' : 'connected' }));
        return;
      }
      if (message.type === 'authorized') { this.authorized = true; this.needsReauth = false; return; }
      if (message.type === 'revoked') { this.revoke(); return; }
      if (message.type !== 'cookies' || typeof message.id !== 'string') return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id); clearTimeout(pending.timer);
      if (!this.authorized) { pending.reject(authError('SESSION_REAUTH_REQUIRED')); return; }
      if (message.error) { this.invalidate(); pending.reject(authError('SESSION_REAUTH_REQUIRED')); return; }
      try { pending.resolve(cookieText(message.cookies)); }
      catch (error) { if (error.code === 'SESSION_REAUTH_REQUIRED') this.invalidate(); pending.reject(error); }
    }, () => socket.destroy()));
  }
  status() {
    return { available: this.available, connected: !!this.client, authorized: this.authorized, needsReauth: this.needsReauth, extensionId: EXTENSION_ID };
  }
  requestCookies(url) {
    if (!supportedUrl(url)) return Promise.reject(authError('BROWSER_SITE_UNSUPPORTED'));
    if (this.needsReauth) return Promise.reject(authError('SESSION_REAUTH_REQUIRED'));
    if (!this.client) return Promise.reject(authError('BROWSER_EXTENSION_REQUIRED'));
    if (!this.authorized) return Promise.reject(authError('SESSION_REAUTH_REQUIRED'));
    return new Promise((resolve, reject) => {
      const id = crypto.randomBytes(16).toString('hex');
      const timer = setTimeout(() => { this.pending.delete(id); reject(authError('BROWSER_EXTENSION_TIMEOUT')); }, this.requestTimeout);
      this.pending.set(id, { resolve, reject, timer });
      this.client.write(encode({ type: 'cookies-request', id, site: 'youtube' }));
    });
  }
  rejectPending(code) {
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(authError(code)); }
    this.pending.clear();
  }
  invalidate() {
    this.needsReauth = true; this.authorized = false;
    this.rejectPending('SESSION_REAUTH_REQUIRED');
    this.client?.write(encode({ type: 'reauth-required' }));
  }
  revoke() {
    this.invalidate(); this.client?.write(encode({ type: 'revoked' })); this.onRevoke();
  }
  disconnect() {
    this.rejectPending('BROWSER_EXTENSION_REQUIRED');
    for (const socket of this.sockets) socket.destroy();
    this.client = null; this.authorized = false;
  }
  close() {
    this.available = false; this.disconnect(); this.server?.close();
    // Do not remove another instance's endpoint.
    try {
      const target = path.join(this.directory, 'endpoint.json');
      if (JSON.parse(fs.readFileSync(target, 'utf8')).token === this.token) fs.unlinkSync(target);
    } catch { /* Already absent. */ }
  }
  async install() {
    if (!this.available || process.platform !== 'win32') throw authError('BROWSER_SETUP_FAILED');
    // Fixed bundled files and fixed per-user registration; no renderer-supplied paths or origins.
    for (const [source, name] of [['native/browser-host.js', 'browser-host.js'], ['shared/native-protocol.js', 'native-protocol.js'], ['shared/browser-auth-policy.js', 'browser-auth-policy.js']]) {
      fs.copyFileSync(path.join(this.sourceRoot, source), path.join(this.directory, name));
    }
    if (/[\r\n%"!]/.test(this.nodePath + this.directory)) throw authError('BROWSER_SETUP_FAILED');
    const wrapper = path.join(this.directory, 'host.cmd');
    fs.writeFileSync(wrapper, `@echo off\r\nchcp 65001 >nul\r\nset NODE_OPTIONS=\r\nset NODE_PATH=\r\n"${this.nodePath}" "${path.join(this.directory, 'browser-host.js')}" %*\r\n`, 'utf8');
    const manifest = path.join(this.directory, 'native-host.json');
    fs.writeFileSync(manifest, JSON.stringify({ name: HOST, description: 'XGet YouTube browser authorization', path: wrapper, type: 'stdio', allowed_origins: [ORIGIN] }, null, 2));
    await new Promise((resolve, reject) => execFile('reg.exe', ['add', `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST}`, '/ve', '/t', 'REG_SZ', '/d', manifest, '/f'], { windowsHide: true, timeout: 10000 }, error => error ? reject(authError('BROWSER_SETUP_FAILED')) : resolve()));
    return { success: true };
  }
}
module.exports = { BrowserBridge };
