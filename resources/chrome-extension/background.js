'use strict';
const HOST = 'com.xgetclone.browser_auth';
const ORIGINS = ['https://*.youtube.com/*'];
const PROTOCOL = 2;
const CONNECTION_ERROR = '与软件的连接已断开。请保持 XGet 打开，登录助手会自动尝试恢复连接。';
const UPDATE_ERROR = '扩展与本机助手版本不匹配。请在当前 XGet 重新安装本机助手，并在 chrome://extensions 重新加载新版登录助手。';
let current = null;
let generation = 0;
let lastError = '';
let intentRevision = 0;
let manualRevision = null;
let retryTimer = null;
let retryAttempt = 0;
let retryBlocked = false;
let reconnectFlight = null;
let consentWrites = Promise.resolve();

function clearRetry() {
  if (retryTimer !== null) clearTimeout(retryTimer);
  retryTimer = null;
}
function resetRecovery() { clearRetry(); retryAttempt = 0; }
function saveConsent(patch, revision) {
  // Serialize writes so a slow earlier grant cannot overwrite a later revocation.
  const write = consentWrites.then(async () => {
    if (revision !== intentRevision) return false;
    await chrome.storage.local.set(patch);
    return revision === intentRevision;
  });
  consentWrites = write.catch(() => {});
  return write;
}
function scheduleReconnect() {
  if (retryBlocked || manualRevision !== null || retryTimer !== null) return;
  const delay = Math.min(1000 * 2 ** retryAttempt, 30000);
  retryAttempt = Math.min(retryAttempt + 1, 5);
  retryTimer = setTimeout(() => { retryTimer = null; void reconnect(); }, delay);
}

function isCurrent(connection) { return current === connection && !connection.closed; }
function closeConnection(connection, reason = CONNECTION_ERROR, retry = true) {
  if (!connection || connection.closed) return;
  connection.closed = true;
  connection.connected = false;
  connection.authorized = false;
  connection.rejectConnect?.(new Error(reason));
  connection.pendingAuth?.reject(new Error(reason));
  const wasCurrent = current === connection;
  if (wasCurrent) { current = null; generation++; lastError = reason; }
  try { connection.port.disconnect(); } catch { /* Already disconnected. */ }
  if (wasCurrent && retry) scheduleReconnect();
}
async function markUnauthorized(reason, removePermission = false, notifyApp = false) {
  const revision = ++intentRevision;
  generation++;
  retryBlocked = true;
  resetRecovery();
  lastError = reason;
  // Revocation must still take effect when the transport already failed.
  if (notifyApp) { try { current?.port.postMessage({ type: 'revoked' }); } catch { /* Local revocation continues. */ } }
  closeConnection(current, reason, false);
  // This stored flag is permission to reconnect, never proof of a live app connection.
  await saveConsent({ authorized: false, needsReauth: !removePermission }, revision);
  if (revision !== intentRevision) return;
  await chrome.action.setBadgeText({ text: removePermission ? '' : '!' });
  await chrome.action.setBadgeBackgroundColor({ color: '#b42318' });
  if (removePermission && revision === intentRevision) await chrome.permissions.remove({ origins: ORIGINS });
}
function connect(fresh = false, explicitRevision = null) {
  if (fresh) closeConnection(current, '正在重新连接当前软件…', false);
  if (current) return current.ready;
  let nativePort;
  try { nativePort = chrome.runtime.connectNative(HOST); }
  catch { lastError = CONNECTION_ERROR; throw new Error(CONNECTION_ERROR); }
  const connection = { port: nativePort, connected: false, authorized: false, closed: false, pendingAuth: null, explicitRevision };
  current = connection;
  connection.ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => closeConnection(connection, '连接超时，暂未恢复。请确认 XGet 已打开，登录助手会继续尝试。'), 6000);
    let settled = false;
    connection.resolveConnect = () => { if (!settled) { settled = true; clearTimeout(timer); resolve(connection); } };
    connection.rejectConnect = error => { if (!settled) { settled = true; clearTimeout(timer); reject(error); } };
  });
  connection.port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError; // Acknowledge Chrome diagnostics without persisting them.
    closeConnection(connection);
  });
  connection.port.onMessage.addListener(message => {
    if (!isCurrent(connection)) return; // A replaced native host must not change current state.
    void receive(connection, message).catch(() => {
      if (isCurrent(connection)) closeConnection(connection, '授权通信失败，请重新连接。');
    });
  });
  return connection.ready;
}
function authorize(connection) {
  if (!isCurrent(connection) || !connection.connected) return Promise.reject(new Error(CONNECTION_ERROR));
  if (connection.authorized) return Promise.resolve();
  if (connection.pendingAuth) return connection.pendingAuth.promise;
  const requestId = crypto.randomUUID();
  let finish;
  const promise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      finish(new Error('软件没有确认授权，登录助手会尝试重新连接。'));
      closeConnection(connection, '软件没有确认授权，登录助手会尝试重新连接。');
    }, 6000);
    finish = error => {
      if (connection.pendingAuth?.requestId !== requestId) return;
      clearTimeout(timer); connection.pendingAuth = null;
      error ? reject(error) : resolve();
    };
  });
  connection.pendingAuth = { requestId, promise, resolve: () => finish(), reject: error => finish(error) };
  try { connection.port.postMessage({ type: 'authorized', protocol: PROTOCOL, connectionId: connection.connectionId, requestId }); }
  catch { closeConnection(connection); }
  return promise;
}
async function receive(connection, message) {
  if (message.type === 'connected') {
    if (connection.connected || message.protocol !== PROTOCOL || !/^[a-f0-9]{32}$/.test(message.connectionId || '') || !/^[a-f0-9]{8}$/.test(message.instanceId || '')) {
      retryBlocked = true; clearRetry(); closeConnection(connection, UPDATE_ERROR, false); return;
    }
    connection.connected = true;
    connection.connectionId = message.connectionId;
    connection.instanceId = message.instanceId;
    if (message.needsReauth) {
      const reason = '登录状态已失效或网站要求验证。请在 YouTube 登录并确认能播放，再点击重新授权。';
      if (connection.explicitRevision === intentRevision && manualRevision === intentRevision) {
        // This greeting answers a new, explicit user request. That request may reauthorize.
        await saveConsent({ authorized: false, needsReauth: true }, intentRevision);
        if (isCurrent(connection) && connection.explicitRevision === intentRevision) lastError = reason;
      } else {
        await markUnauthorized(reason);
        return;
      }
    }
    if (isCurrent(connection)) { lastError = message.needsReauth ? lastError : ''; connection.resolveConnect(); }
    return;
  }
  // Older helpers use reauth-required as their first greeting.
  if (!connection.connected) { retryBlocked = true; clearRetry(); closeConnection(connection, UPDATE_ERROR, false); return; }
  if (message.type === 'authorization-confirmed') {
    const pending = connection.pendingAuth;
    if (!pending || message.protocol !== PROTOCOL || message.connectionId !== connection.connectionId || message.requestId !== pending.requestId) return;
    connection.authorized = true; lastError = ''; resetRecovery();
    pending.resolve();
  } else if (message.type === 'protocol-error') {
    retryBlocked = true; clearRetry(); closeConnection(connection, UPDATE_ERROR, false);
  } else if (message.type === 'reauth-required') {
    await markUnauthorized('登录状态已失效或网站要求验证。请在 YouTube 登录并确认能播放，再点击重新授权。');
  } else if (message.type === 'revoked') {
    await markUnauthorized('授权已撤销。', true);
  } else if (message.type === 'cookies-request') {
    if (message.site !== 'youtube' || !/^[a-f0-9]{32}$/.test(message.id)) return;
    const revision = generation;
    const state = await chrome.storage.local.get('authorized');
    const permitted = await chrome.permissions.contains({ origins: ORIGINS });
    if (!isCurrent(connection) || revision !== generation) return;
    if (!connection.authorized || !state.authorized || !permitted) {
      connection.port.postMessage({ type: 'cookies', id: message.id, error: 'REAUTH_REQUIRED' }); return;
    }
    try {
      const cookies = await chrome.cookies.getAll({ domain: 'youtube.com' });
      if (!isCurrent(connection) || revision !== generation || !connection.authorized) return;
      connection.port.postMessage({ type: 'cookies', id: message.id, cookies: cookies.filter(c => !c.partitionKey).map(c => ({ domain: c.domain, path: c.path, name: c.name, value: c.value, secure: c.secure, httpOnly: c.httpOnly, session: c.session, expirationDate: c.expirationDate })) });
    } catch {
      if (isCurrent(connection)) connection.port.postMessage({ type: 'cookies', id: message.id, error: 'REAUTH_REQUIRED' });
    }
  }
}
async function status() {
  await consentWrites;
  const saved = await chrome.storage.local.get(['authorized', 'needsReauth']);
  return { authorized: !!current?.authorized, connected: !!current?.connected, authorizationGranted: !!saved.authorized, needsReauth: !!saved.needsReauth, reconnecting: !retryBlocked && (retryTimer !== null || reconnectFlight !== null || manualRevision !== null), instanceId: current?.instanceId || '', error: lastError };
}
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html')) return false;
  (async () => {
    if (message.type === 'authorize') {
      const revision = ++intentRevision;
      manualRevision = revision; retryBlocked = false; resetRecovery();
      try {
        if (!await chrome.permissions.contains({ origins: ORIGINS })) return { error: '需要允许访问 YouTube 才能授权。' };
        if (revision !== intentRevision) return status();
        // Explicit reconnect always replaces the old host, including an automatic attempt.
        const connection = await connect(true, revision);
        if (revision !== intentRevision || !isCurrent(connection)) return status();
        generation++;
        if (!await saveConsent({ authorized: true, needsReauth: false }, revision)) return status();
        const permitted = await chrome.permissions.contains({ origins: ORIGINS });
        if (revision !== intentRevision || !isCurrent(connection)) return status();
        if (!permitted) { await markUnauthorized('授权已撤销。', true); return status(); }
        await authorize(connection);
        if (revision === intentRevision && isCurrent(connection)) await chrome.action.setBadgeText({ text: '' });
      } finally {
        if (manualRevision === revision) {
          manualRevision = null;
          if (!current && revision === intentRevision) scheduleReconnect();
        }
      }
    } else if (message.type === 'revoke') {
      await markUnauthorized('授权已撤销。', true, true);
    }
    return status();
  })().then(respond, async () => respond({ ...await status(), error: lastError || '暂时无法连接，请确认 XGet 已打开。首次使用时需安装本机助手。' }));
  return true;
});
chrome.permissions.onRemoved.addListener(permissions => {
  if (permissions.origins?.some(origin => ORIGINS.includes(origin))) {
    void markUnauthorized('授权已撤销。', true, true);
  }
});
function reconnect() {
  if (retryBlocked || manualRevision !== null) return Promise.resolve();
  if (reconnectFlight) return reconnectFlight;
  clearRetry();
  const revision = intentRevision;
  const operation = (async () => {
    try {
      await consentWrites;
      const saved = await chrome.storage.local.get('authorized');
      const permitted = await chrome.permissions.contains({ origins: ORIGINS });
      if (revision !== intentRevision || !saved.authorized || !permitted) { if (revision === intentRevision) resetRecovery(); return; }
      const connection = await connect();
      await consentWrites;
      const latest = await chrome.storage.local.get('authorized');
      const stillPermitted = await chrome.permissions.contains({ origins: ORIGINS });
      if (revision !== intentRevision || !isCurrent(connection) || !latest.authorized || !stillPermitted) return;
      await authorize(connection);
    } catch {
      if (revision === intentRevision) scheduleReconnect();
    }
  })();
  reconnectFlight = operation;
  void operation.finally(() => { if (reconnectFlight === operation) reconnectFlight = null; });
  return operation;
}
async function ensureReconnectAlarm() {
  try {
    if (!await chrome.alarms.get('reconnect')) await chrome.alarms.create('reconnect', { periodInMinutes: 1 });
  } catch { /* Transport retry also uses a timer; no raw browser diagnostics are persisted. */ }
}
chrome.runtime.onStartup.addListener(() => { void ensureReconnectAlarm(); void reconnect(); });
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'reconnect') void reconnect(); });
void ensureReconnectAlarm();
void reconnect();
