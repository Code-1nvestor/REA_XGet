'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');

const PARTITION = 'persist:xget-browser';
const HOME = pathToFileURL(path.join(__dirname, '../renderer/newtab.html')).href;

function isWebURL(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}

function deny(event) {
  event.preventDefault();
}

function secureSessions(session) {
  const browser = session.fromPartition(PARTITION);
  for (const target of [session.defaultSession, browser]) {
    target.setPermissionCheckHandler(() => false);
    target.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    target.setDevicePermissionHandler(() => false);
    target.setDisplayMediaRequestHandler((_request, callback) => callback(null));
    // Downloads must go through the task queue, even for attachment responses.
    target.on('will-download', deny);
  }
  // Programmatic loadURL() skips will-navigate. Keep the browser partition
  // separate from local application pages, including all file subresources.
  // The media sniffer uses onResponseStarted, independent of this hook.
  browser.webRequest.onBeforeRequest((details, callback) => {
    const { url, resourceType } = details;
    const main = resourceType === 'mainFrame';
    const blocked = main ? url !== HOME && !isWebURL(url) : /^file:/i.test(url);
    callback({ cancel: blocked });
  });
}

function secureGuest(guest) {
  function checkNavigation(event) {
    if (isWebURL(event.url)) return;
    if (event.isMainFrame && event.url === HOME) return;
    if (event.isMainFrame === false && ['about:blank', 'about:srcdoc'].includes(event.url)) return;
    deny(event);
  }
  guest.on('will-navigate', checkNavigation);
  guest.on('will-frame-navigate', checkNavigation);
  guest.on('will-redirect', checkNavigation);
  guest.on('will-attach-webview', deny);
  guest.setWindowOpenHandler(({ url, postBody }) => {
    // Plain links can reuse this guest. Never replay a form or create a window.
    if (!postBody && isWebURL(url)) {
      guest.loadURL(url).catch(() => { /* did-fail-load handles navigation errors */ });
    }
    return { action: 'deny' };
  });
}

function secureWindow(win, allowWebview) {
  const host = win.webContents;
  host.setWindowOpenHandler(() => ({ action: 'deny' }));
  host.on('will-navigate', deny);
  host.on('will-frame-navigate', deny);
  host.on('will-redirect', deny);
  host.on('will-attach-webview', (event, prefs, params) => {
    if (!allowWebview || params.partition !== PARTITION || params.src !== HOME ||
        params.webpreferences || params.allowpopups) {
      return deny(event);
    }
    delete prefs.preload;
    delete prefs.preloadURL;
    delete params.preload;
    Object.assign(prefs, {
      partition: PARTITION,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      plugins: false,
      disableDialogs: true,
    });
  });
  if (allowWebview) host.on('did-attach-webview', (_event, guest) => secureGuest(guest));
}

module.exports = { secureWindow, secureSessions };
