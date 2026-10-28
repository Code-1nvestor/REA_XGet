'use strict';
const HOST = 'com.xgetclone.browser_auth';
const ORIGINS = ['https://*.youtube.com/*'];
let port = null;
let connected = false;
let connecting = null;
let lastError = '';
let generation = 0;
async function markUnauthorized(reason, removePermission = false) {
  generation++;
  await chrome.storage.local.set({ authorized: false, needsReauth: !removePermission });
  lastError = reason;
  await chrome.action.setBadgeText({ text: removePermission ? '' : '!' });
  await chrome.action.setBadgeBackgroundColor({ color: '#b42318' });
  if (removePermission) await chrome.permissions.remove({ origins: ORIGINS });
}
function connect() {
  if (connected && port) return Promise.resolve();
  if (connecting) return connecting;
  connecting = new Promise((resolve, reject) => {
    let settled = false;
    const candidate = chrome.runtime.connectNative(HOST);
    port = candidate;
    const timer = setTimeout(() => {
      candidate.disconnect();
      if (port === candidate) { connected = false; port = null; }
      finish(new Error('连接超时'));
    }, 6000);
    const finish = error => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      error ? reject(error) : resolve();
    };
    candidate.onDisconnect.addListener(() => {
      // Read lastError to acknowledge it, but never store raw native host diagnostics.
      void chrome.runtime.lastError;
      if (port === candidate) { connected = false; port = null; }
      lastError = '尚未连接软件。请打开 XGet，并在设置中安装本机助手，再点击授权连接。';
      finish(new Error(lastError));
    });
    candidate.onMessage.addListener(message => {
      void (async () => {
        if (message.type === 'connected' || message.type === 'reauth-required') {
          connected = true;
          if (message.type === 'reauth-required') {
            await markUnauthorized('登录状态已失效或网站要求验证。请在 YouTube 登录并确认能播放，再点击重新授权。');
          } else {
            const state = await chrome.storage.local.get('authorized');
            if (state.authorized && await chrome.permissions.contains({ origins: ORIGINS })) candidate.postMessage({ type: 'authorized' });
            lastError = '';
          }
          finish();
        } else if (message.type === 'revoked') {
          await markUnauthorized('授权已撤销。', true);
        } else if (message.type === 'cookies-request') {
          const currentGeneration = generation;
          const state = await chrome.storage.local.get('authorized');
          if (message.site !== 'youtube' || !/^[a-f0-9]{32}$/.test(message.id)) return;
          if (!state.authorized || !await chrome.permissions.contains({ origins: ORIGINS })) {
            candidate.postMessage({ type: 'cookies', id: message.id, error: 'REAUTH_REQUIRED' }); return;
          }
          try {
            const cookies = await chrome.cookies.getAll({ domain: 'youtube.com' });
            if (currentGeneration !== generation) return;
            candidate.postMessage({ type: 'cookies', id: message.id, cookies: cookies.filter(c => !c.partitionKey).map(c => ({ domain: c.domain, path: c.path, name: c.name, value: c.value, secure: c.secure, httpOnly: c.httpOnly, session: c.session, expirationDate: c.expirationDate })) });
          } catch {
            candidate.postMessage({ type: 'cookies', id: message.id, error: 'REAUTH_REQUIRED' });
          }
        }
      })().catch(() => { lastError = '授权通信失败，请重新授权连接。'; });
    });
  }).finally(() => { connecting = null; });
  return connecting;
}
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html')) return false;
  (async () => {
    if (message.type === 'authorize') {
      if (!await chrome.permissions.contains({ origins: ORIGINS })) return { error: '需要允许访问 YouTube 才能授权。' };
      await connect();
      generation++;
      await chrome.storage.local.set({ authorized: true, needsReauth: false });
      port.postMessage({ type: 'authorized' }); lastError = '';
      await chrome.action.setBadgeText({ text: '' });
    } else if (message.type === 'revoke') {
      port?.postMessage({ type: 'revoked' });
      await markUnauthorized('授权已撤销。', true);
    }
    const state = await chrome.storage.local.get(['authorized', 'needsReauth']);
    return { ...state, connected, error: lastError };
  })().then(respond, () => respond({ connected: false, error: lastError || '连接失败，请先打开 XGet 并安装本机助手。' }));
  return true;
});
chrome.permissions.onRemoved.addListener(permissions => {
  if (permissions.origins?.some(origin => ORIGINS.includes(origin))) {
    port?.postMessage({ type: 'revoked' });
    void chrome.storage.local.set({ authorized: false }); generation++;
  }
});
async function reconnect() {
  const state = await chrome.storage.local.get('authorized');
  if (state.authorized) await connect().catch(() => {});
}
chrome.runtime.onStartup.addListener(reconnect);
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'reconnect') void reconnect(); });
chrome.alarms.create('reconnect', { periodInMinutes: 1 });
void reconnect();
