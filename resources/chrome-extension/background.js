'use strict';
const HOST = 'com.xgetclone.browser_auth';
const ORIGINS = ['https://*.youtube.com/*'];
const PROTOCOL = 2;
const CONNECTION_ERROR = '尚未连接软件。请打开 XGet，并在设置中安装本机助手，再点击授权连接。';
const UPDATE_ERROR = '扩展与本机助手版本不匹配。请在当前 XGet 重新安装本机助手，并在 chrome://extensions 重新加载新版登录助手。';
let current = null;
let generation = 0;
let lastError = '';

function isCurrent(connection) { return current === connection && !connection.closed; }
function closeConnection(connection, reason = CONNECTION_ERROR) {
  if (!connection || connection.closed) return;
  connection.closed = true;
  connection.connected = false;
  connection.authorized = false;
  connection.rejectConnect?.(new Error(reason));
  connection.pendingAuth?.reject(new Error(reason));
  if (current === connection) { current = null; generation++; lastError = reason; }
  try { connection.port.disconnect(); } catch { /* Already disconnected. */ }
}
async function markUnauthorized(reason, removePermission = false) {
  generation++;
  lastError = reason;
  if (current) {
    current.authorized = false;
    current.pendingAuth?.reject(new Error(reason));
  }
  // This stored flag is permission to reconnect, never proof of a live app connection.
  await chrome.storage.local.set({ authorized: false, needsReauth: !removePermission });
  await chrome.action.setBadgeText({ text: removePermission ? '' : '!' });
  await chrome.action.setBadgeBackgroundColor({ color: '#b42318' });
  if (removePermission) await chrome.permissions.remove({ origins: ORIGINS });
}
function connect(fresh = false) {
  if (fresh) closeConnection(current, '正在重新连接当前软件…');
  if (current) return current.ready;
  let nativePort;
  try { nativePort = chrome.runtime.connectNative(HOST); }
  catch { lastError = CONNECTION_ERROR; throw new Error(CONNECTION_ERROR); }
  const connection = { port: nativePort, connected: false, authorized: false, closed: false, pendingAuth: null };
  current = connection;
  connection.ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => closeConnection(connection, '连接超时。请打开 XGet 并重新安装本机助手，然后重新连接。'), 6000);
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
      finish(new Error('软件没有确认授权。请在当前 XGet 安装本机助手，再重新连接。'));
      closeConnection(connection, '软件没有确认授权。请在当前 XGet 安装本机助手，再重新连接。');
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
      closeConnection(connection, UPDATE_ERROR); return;
    }
    connection.connected = true;
    connection.connectionId = message.connectionId;
    connection.instanceId = message.instanceId;
    if (message.needsReauth) await markUnauthorized('登录状态已失效或网站要求验证。请在 YouTube 登录并确认能播放，再点击重新授权。');
    if (isCurrent(connection)) { lastError = message.needsReauth ? lastError : ''; connection.resolveConnect(); }
    return;
  }
  // Older helpers use reauth-required as their first greeting.
  if (!connection.connected) { closeConnection(connection, UPDATE_ERROR); return; }
  if (message.type === 'authorization-confirmed') {
    const pending = connection.pendingAuth;
    if (!pending || message.protocol !== PROTOCOL || message.connectionId !== connection.connectionId || message.requestId !== pending.requestId) return;
    connection.authorized = true; lastError = '';
    pending.resolve();
  } else if (message.type === 'protocol-error') {
    closeConnection(connection, UPDATE_ERROR);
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
  const saved = await chrome.storage.local.get(['authorized', 'needsReauth']);
  return { authorized: !!current?.authorized, connected: !!current?.connected, authorizationGranted: !!saved.authorized, needsReauth: !!saved.needsReauth, instanceId: current?.instanceId || '', error: lastError };
}
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html')) return false;
  (async () => {
    if (message.type === 'authorize') {
      if (!await chrome.permissions.contains({ origins: ORIGINS })) return { error: '需要允许访问 YouTube 才能授权。' };
      // The button explicitly reconnects to the registry's current native host, even if an old port lives.
      const connection = await connect(true);
      generation++;
      await chrome.storage.local.set({ authorized: true, needsReauth: false });
      await authorize(connection);
      await chrome.action.setBadgeText({ text: '' });
    } else if (message.type === 'revoke') {
      current?.port.postMessage({ type: 'revoked' });
      await markUnauthorized('授权已撤销。', true);
    }
    return status();
  })().then(respond, async () => respond({ ...await status(), error: lastError || '连接失败，请先打开 XGet 并安装本机助手。' }));
  return true;
});
chrome.permissions.onRemoved.addListener(permissions => {
  if (permissions.origins?.some(origin => ORIGINS.includes(origin))) {
    current?.port.postMessage({ type: 'revoked' });
    if (current) { current.authorized = false; current.pendingAuth?.reject(new Error('授权已撤销')); }
    void chrome.storage.local.set({ authorized: false }); generation++;
  }
});
async function reconnect() {
  const saved = await chrome.storage.local.get('authorized');
  if (!saved.authorized || !await chrome.permissions.contains({ origins: ORIGINS })) return;
  try {
    const connection = await connect();
    const latest = await chrome.storage.local.get('authorized');
    if (latest.authorized) await authorize(connection);
  } catch { /* Next startup/alarm retries; saved permission survives transport failures. */ }
}
chrome.runtime.onStartup.addListener(reconnect);
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'reconnect') void reconnect(); });
chrome.alarms.create('reconnect', { periodInMinutes: 1 });
void reconnect();
