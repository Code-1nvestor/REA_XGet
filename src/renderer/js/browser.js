/**
 * XGet Clone - 内嵌浏览器前端逻辑
 * 负责地址栏导航、前进后退、媒体嗅探面板展示
 */
(function () {
  'use strict';

  function $(sel) { return document.querySelector(sel); }

  const webview = $('#bw-webview');
  const urlBar = $('#bw-url');
  const mediaPanel = $('#bw-media-panel');
  const mediaList = $('#bw-media-list');
  const mediaCount = $('#bw-media-count');

  if (!webview) return;

  let mediaItems = [];

  // ---------- 地址栏 ----------
  const homeURL = new URL('./newtab.html', location.href).href;
  function webURL(input) {
    try {
      const url = new URL(input);
      if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.href;
    } catch { /* 输入不是完整网址 */ }
    return '';
  }

  function normalizeUrl(input) {
    const text = (input || '').trim();
    if (!text) return '';
    if (/^[a-z][a-z0-9+.-]*:/i.test(text)) return webURL(text);
    if (/^[\w-]+(\.[\w-]+)+(\/.*)?$/.test(text)) return webURL('https://' + text);
    return 'https://www.bing.com/search?q=' + encodeURIComponent(text);
  }

  async function navigate(url) {
    if (!url) return;
    try {
      await webview.loadURL(url);
    } catch {
      // did-fail-load 处理失败；不在日志中记录可能带令牌的 URL。
    }
  }

  urlBar.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      navigate(normalizeUrl(urlBar.value));
    }
  });

  // 聚焦地址栏时全选，方便替换
  urlBar.addEventListener('focus', () => urlBar.select());

  $('#bw-back').addEventListener('click', () => {
    if (webview.canGoBack()) webview.goBack();
  });
  $('#bw-forward').addEventListener('click', () => {
    if (webview.canGoForward()) webview.goForward();
  });
  $('#bw-reload').addEventListener('click', () => webview.reload());
  $('#bw-home').addEventListener('click', () => {
    navigate(homeURL);
    urlBar.value = '';
  });

  // ---------- webview 事件 ----------
  function syncUrl(url) {
    // 主页不显示 file:// 路径
    if (url === homeURL) {
      urlBar.value = '';
    } else {
      urlBar.value = url || '';
    }
  }

  webview.addEventListener('did-navigate', (e) => syncUrl(e.url));
  webview.addEventListener('did-navigate-in-page', (e) => {
    if (e.isMainFrame) syncUrl(e.url);
  });
  webview.addEventListener('did-start-loading', () => {
    document.title = '加载中... - XGet Clone';
  });
  webview.addEventListener('did-stop-loading', () => {
    document.title = 'XGet Clone';
  });
  webview.addEventListener('did-fail-load', (e) => {
    // -3 是用户主动中断，忽略
    if (e.errorCode !== -3 && e.isMainFrame) {
      console.warn('页面加载失败:', e.errorDescription);
    }
  });

  // ---------- 下载当前页 ----------
  $('#bw-download-page').addEventListener('click', () => {
    const url = webview.getURL();
    if (!webURL(url)) {
      alert('当前没有可下载的网页地址');
      return;
    }
    sendToDownloader(url);
  });

  function sendToDownloader(url) {
    if (!webURL(url)) return;
    // 切换到下载页并填入地址
    const tabs = document.querySelectorAll('.nav-tab');
    tabs.forEach((t) => {
      if (t.dataset.page === 'downloader') t.click();
    });
    const input = document.getElementById('url-input');
    if (input) input.value = url;
    if (typeof window.xgetAnalyzeUrl === 'function') {
      window.xgetAnalyzeUrl(url);
    }
  }

  // ---------- 媒体面板 ----------
  $('#bw-toggle-media').addEventListener('click', () => {
    mediaPanel.classList.toggle('hidden');
  });

  $('#bw-media-clear').addEventListener('click', async () => {
    mediaItems = [];
    await window.api.browser.clearMedia();
    renderMedia();
  });

  function formatSize(bytes) {
    if (!bytes) return '大小未知';
    if (bytes > 1024 * 1024 * 1024) return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB';
    if (bytes > 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
    if (bytes > 1024) return (bytes / 1024).toFixed(0) + ' KB';
    return bytes + ' B';
  }

  function typeLabel(contentType) {
    if (!contentType) return '媒体';
    if (contentType.includes('mpegurl') || contentType.includes('dash')) return '流媒体';
    if (contentType.startsWith('audio')) return '音频';
    if (contentType.startsWith('video')) return '视频';
    return '媒体';
  }

  function renderMedia() {
    mediaCount.textContent = String(mediaItems.length);
    if (mediaItems.length === 0) {
      mediaList.innerHTML = '<div class="media-empty">播放网页视频后<br/>此处会自动出现可下载地址</div>';
      return;
    }

    mediaList.innerHTML = '';
    mediaItems.forEach((item) => {
      const div = document.createElement('div');
      div.className = 'media-item';

      const urlDiv = document.createElement('div');
      urlDiv.className = 'm-url';
      urlDiv.textContent = item.url;
      urlDiv.title = item.url;

      const metaDiv = document.createElement('div');
      metaDiv.className = 'm-meta';
      metaDiv.textContent = `${typeLabel(item.contentType)} · ${formatSize(item.size)}`;

      const btn = document.createElement('button');
      btn.className = 'btn-primary btn-small';
      btn.textContent = '加入下载';
      btn.addEventListener('click', () => sendToDownloader(item.url));

      div.appendChild(urlDiv);
      div.appendChild(metaDiv);
      div.appendChild(btn);
      mediaList.appendChild(div);
    });
  }

  // 接收主进程嗅探结果
  if (window.api && window.api.browser) {
    window.api.browser.onMediaDetected((item) => {
      // 去重
      if (!webURL(item.url) || mediaItems.some((m) => m.url === item.url)) return;
      mediaItems.unshift(item);
      if (mediaItems.length > 100) mediaItems.pop();
      renderMedia();
    });

    // 首次加载已有结果
    window.api.browser.getMedia().then((list) => {
      if (Array.isArray(list) && list.length > 0) {
        mediaItems = list.filter(item => webURL(item.url));
        renderMedia();
      }
    });
  }
})();
