/**
 * XGet Clone - 内嵌浏览器媒体嗅探模块（主进程）
 * 监听 webview 的网络响应，识别视频/音频/流媒体地址
 */
const { app } = require('electron');

// 已发现的媒体地址（去重）
const detectedMedia = new Map(); // url -> { url, contentType, size, pageUrl, time }
const MAX_ITEMS = 200;

// 需要忽略的地址特征（广告/埋点/小图）
const BLOCK_PATTERNS = [
  /\/ads?\//i, /doubleclick/i, /googlesyndication/i, /analytics/i,
  /\/track/i, /pixel\.gif/i, /beacon/i, /\.(gif|png|jpg|jpeg|webp|ico|svg|css|woff2?|ttf)$/i,
];

// 媒体判定
const MEDIA_EXT = /\.(mp4|m4v|webm|mkv|flv|mov|avi|ts|m3u8|mpd|mp3|m4a|aac|flac|wav|ogg)(\?|$)/i;

function isMediaResponse(details) {
  const url = details.url || '';
  if (BLOCK_PATTERNS.some((re) => re.test(url))) return false;

  // 1) 根据 Content-Type 判断
  const headers = details.responseHeaders || {};
  let contentType = '';
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'content-type') {
      const value = headers[key];
      contentType = Array.isArray(value) ? value[0] : value;
      break;
    }
  }
  if (contentType) {
    const ct = contentType.toLowerCase();
    if (ct.startsWith('video/') || ct.startsWith('audio/') ||
        ct.includes('mpegurl') || ct.includes('dash+xml') || ct.includes('octet-stream')) {
      // octet-stream 需要 URL 特征佐证
      if (ct.includes('octet-stream') && !MEDIA_EXT.test(url)) {
        return null;
      }
      return { contentType };
    }
  }
  // 2) 根据 URL 扩展名判断
  if (MEDIA_EXT.test(url)) {
    return { contentType: contentType || 'unknown' };
  }
  return null;
}

function attachToWebview(contents, notify) {
  const session = contents.session;
  const key = '__xgetSnifferAttached';
  if (session[key]) return; // 同一 session 只挂一次
  session[key] = true;

  session.webRequest.onResponseStarted({ urls: ['*://*/*'] }, (details) => {
    // 只关心主框架/子框架的资源，跳过 websocket
    if (details.resourceType === 'websocket') return;
    const hit = isMediaResponse(details);
    if (!hit) return;

    const url = details.url;
    if (detectedMedia.has(url)) return;

    let size = 0;
    const headers = details.responseHeaders || {};
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === 'content-length') {
        const v = headers[k];
        size = parseInt(Array.isArray(v) ? v[0] : v, 10) || 0;
        break;
      }
    }

    const item = {
      url,
      contentType: hit.contentType,
      size,
      pageUrl: details.frame?.url || details.referrer || '',
      time: Date.now(),
    };
    detectedMedia.set(url, item);

    // 控制上限
    if (detectedMedia.size > MAX_ITEMS) {
      const oldest = detectedMedia.keys().next().value;
      detectedMedia.delete(oldest);
    }

    notify(item);
  });
}

/**
 * 初始化媒体嗅探
 * @param {Function} getMainWindow 返回主窗口（或 null）
 */
function initMediaSniffer(getMainWindow) {
  const notify = (item) => {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('browser:mediaDetected', item);
    }
  };

  app.on('web-contents-created', (event, contents) => {
    if (contents.getType() === 'webview') {
      attachToWebview(contents, notify);
    }
  });
}

function getDetectedMedia() {
  return Array.from(detectedMedia.values()).sort((a, b) => b.time - a.time);
}

function clearDetectedMedia() {
  detectedMedia.clear();
}

module.exports = { initMediaSniffer, getDetectedMedia, clearDetectedMedia, isMediaResponse };
