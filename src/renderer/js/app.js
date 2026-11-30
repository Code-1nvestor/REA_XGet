/**
 * XGet Clone - 渲染进程应用逻辑
 * 包含：标签切换、下载管理器核心、解析弹窗、设置管理
 */
(function () {
  'use strict';

  // ===== 状态管理 =====
  const state = {
    config: null,
    downloads: new Map(),
    isParsing: false,
    parseResult: null,  // 当前解析结果
    selectedFormat: null,
    // 一键下载模式
    oneClick: {
      enabled: false,
      quality: 'best',
      format: 'original',
      subtitleMode: 'none',
      subtitleLang: 'zh',
      cover: false,
    },
  };

  // ===== 工具函数 =====
  function $(sel) { return document.querySelector(sel); }
  function $$(sel) { return document.querySelectorAll(sel); }

  function showToast(msg, type) {
    const toast = $('#toast');
    toast.textContent = msg;
    toast.className = 'show' + (type ? ' ' + type : '');
    setTimeout(() => { toast.className = ''; }, 2500);
  }

  function showOperationError(result, title = '解析失败') {
    $('#parse-error-title').textContent = title;
    $('#parse-error-message').textContent = result.error || '请求未完成';
    $('#parse-error-action').textContent = result.action || '请重试；若持续失败，请提供软件版本和错误信息。';
    $('#parse-error-code').textContent = result.code ? '错误编号：' + result.code : '';
    $('#parse-error').hidden = false;
  }
  $('#parse-error-settings').addEventListener('click', () => openSettings());
  $('#parse-error-dismiss').addEventListener('click', () => { $('#parse-error').hidden = true; });

  function formatDuration(seconds) {
    if (!seconds || isNaN(seconds)) return '--';
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    if (h > 0) return `${h}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;
    return `${m}:${String(s).padStart(2,'0')}`;
  }

  function formatStatus(status) {
    const map = {
      waiting: '排队中', preparing: '准备中', downloading: '下载中',
      merging: '合并中', checking: '校验文件', completed: '已完成',
      failed: '失败', paused: '已暂停', interrupted: '上次中断',
    };
    return map[status] || status;
  }

  // ===== 标签页切换 =====
  $$('.nav-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      const page = tab.dataset.page;
      $$('.nav-tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      $$('.page').forEach((p) => p.classList.remove('active'));
      $('#page-' + page).classList.add('active');
    });
  });

  // ===== 主题切换 =====
  $('#btn-theme').addEventListener('click', () => {
    const current = document.documentElement.getAttribute('data-theme');
    const next = current === 'dark' ? 'white' : 'dark';
    document.documentElement.setAttribute('data-theme', next === 'white' ? '' : next);
    if (state.config) {
      window.api.config.set({ theme: next });
      state.config.theme = next;
    }
  });

  function applyTheme(theme) {
    if (theme === 'dark') {
      document.documentElement.setAttribute('data-theme', 'dark');
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
  }

  // ===== 配置加载 =====
  async function loadConfig() {
    state.config = await window.api.config.get();
    applyTheme(state.config.theme);
    // 填充设置表单
    $('#set-language').value = state.config.language;
    $('#set-theme').value = state.config.theme;
    $('#set-close-behavior').value = state.config.closeBehavior === 'tray' ? 'tray' : 'quit';
    $('#set-dl-dir').value = state.config.downloadDir;
    $('#set-concurrent').value = String(state.config.maxConcurrent);
    $('#set-speed').value = state.config.speedLimit;
    $('#set-mp4').checked = state.config.preferMp4;
    $('#set-cookies').checked = state.config.useCookies;
    $('#set-cookie-browser').value = state.config.cookieBrowser;
    $('#set-cookie-source').value = state.config.cookieSource || 'extension';
    $('#set-privacy').checked = state.config.privacyMode;
    $('#set-sound').checked = state.config.playSound;
    // 代理设置
    const proxy = state.config.proxy || {};
    $('#set-proxy-enabled').checked = proxy.enabled || false;
    $('#set-proxy-type').value = proxy.type || 'http';
    $('#set-proxy-server').value = proxy.server || '127.0.0.1';
    $('#set-proxy-port').value = proxy.port || '';
    updateProxyDetailVisibility();
    // 在线验证服务器设置
    const licServer = state.config.licenseServer || {};
    $('#lic-server-enabled').checked = licServer.enabled || false;
    $('#lic-server-url').value = licServer.url || '';
    $('#lic-server-key').value = licServer.apiKey || '';
  }

  // ===== 授权信息 =====
  const LEVEL_LABELS = { free: '免费版', pro: '专业版', admin: '管理员版' };

  async function refreshLicenseUI() {
    if (!window.api.license || !$('#lic-level')) return;
    const lic = await window.api.license.get();
    $('#lic-level').textContent = LEVEL_LABELS[lic.level] || lic.level;
    $('#lic-machine').textContent = lic.machineId;

    // 管理员徽章
    $('#lic-admin-badge').style.display = lic.level === 'admin' ? 'inline' : 'none';

    // 每日下载提示
    if (lic.level === 'free') {
      $('#lic-daily').textContent = `今日已下载 ${lic.dailyCount} / ${lic.freeLimits.dailyDownloads} 个（免费版）`;
    } else if (lic.level === 'admin') {
      $('#lic-daily').textContent = '管理员权限：不受任何限制';
    } else {
      $('#lic-daily').textContent = lic.expireAt
        ? `专业版 · 有效期至 ${new Date(lic.expireAt * 1000).toLocaleDateString('zh-CN')}`
        : '专业版 · 永久有效';
    }
  }

  $('#lic-activate').addEventListener('click', async () => {
    const code = $('#lic-input').value.trim();
    if (!code) { showToast('请输入激活码', 'error'); return; }
    const result = await window.api.license.activate(code);
    if (result.success) {
      showToast('激活成功：' + LEVEL_LABELS[result.level], 'success');
      $('#lic-input').value = '';
      refreshLicenseUI();
    } else {
      showToast('激活失败：' + (result.error || '未知错误'), 'error');
    }
  });

  // 激活码输入框回车触发激活
  $('#lic-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('#lic-activate').click();
  });


  // 代理详情行的显示/隐藏
  function updateProxyDetailVisibility() {
    const row = $('#proxy-detail-row');
    if ($('#set-proxy-enabled').checked) {
      row.style.display = 'flex';
    } else {
      row.style.display = 'none';
    }
  }
  $('#set-proxy-enabled').addEventListener('change', updateProxyDetailVisibility);

  // 自动检测系统代理
  $('#set-proxy-autodetect').addEventListener('click', async () => {
    // 通过读取系统环境变量获取代理信息
    const proxy = window.api.getSystemProxy ? await window.api.getSystemProxy() : null;
    if (proxy && proxy.server) {
      $('#set-proxy-server').value = proxy.server;
      $('#set-proxy-port').value = proxy.port || '';
      if (proxy.type) $('#set-proxy-type').value = proxy.type;
      showToast('已检测到系统代理: ' + proxy.server + ':' + (proxy.port || ''), 'success');
    } else {
      showToast('未检测到系统代理设置', 'error');
    }
  });

  // ===== 设置弹窗 =====
  function openSettings() {
    $('#settings-modal').classList.add('show');
    refreshLicenseUI();
    refreshBrowserAuth();
  }
  window.openSettings = openSettings;

  async function refreshBrowserAuth() {
    try {
      const status = await window.api.browserAuth.status();
      $('#browser-auth-status').textContent = status.protocolMismatch ? '扩展版本不匹配：请在 chrome://extensions 重新加载当前版本的 XGet 登录助手，然后重新连接。Chrome 无需关闭。'
        : status.needsReauth ? '需要重新授权：保持 Chrome 打开，登录 YouTube 并确认能播放，然后在扩展中重新授权。'
        : status.authorized && status.connected ? '已连接且已授权。开启 Cookie 并保存设置后，可保持 Chrome 打开进行解析和下载。'
        : status.recovering ? '正在等待登录助手恢复连接，请保持 Chrome 和软件打开。'
        : status.connected ? '扩展已连接，正在等待授权确认；首次使用请点击扩展中的授权按钮。' : '扩展暂未连接。已授权的助手会自动尝试恢复；持续未连接时，请打开扩展重新连接。首次使用请完成上方一次性设置。';
      if (/^[a-f0-9]{8}$/.test(status.instanceId || '')) $('#browser-auth-status').textContent += ' 当前窗口编号：' + status.instanceId + '（应与扩展显示一致）。';
    } catch { $('#browser-auth-status').textContent = '暂时无法检查连接，请重新打开设置。'; }
  }
  $('#browser-auth-refresh').addEventListener('click', refreshBrowserAuth);
  for (const [id, operation] of [['install', 'install'], ['folder', 'openFolder'], ['revoke', 'revoke']]) {
    $('#browser-auth-' + id).addEventListener('click', async () => {
      try {
        const result = await window.api.browserAuth[operation]();
        $('#browser-auth-status').textContent = result.success ? ({ install: '本机助手已安装。下一步：加载扩展，并在扩展中授权连接。', folder: '已打开扩展文件夹，请在 Chrome 中加载该文件夹。', revoke: '已撤销实时授权并停止相关任务。' })[id] : `${result.error || '操作失败'} ${result.action || ''}`;
      } catch { $('#browser-auth-status').textContent = '操作未完成，请重试。'; }
    });
  }

  $('#btn-settings').addEventListener('click', openSettings);

  $('#set-choose-dl').addEventListener('click', async () => {
    const dir = await window.api.config.chooseDir();
    if (dir) {
      $('#set-dl-dir').value = dir;
    }
  });

  $('#settings-save').addEventListener('click', async () => {
    const patch = {
      language: $('#set-language').value,
      theme: $('#set-theme').value,
      closeBehavior: $('#set-close-behavior').value,
      downloadDir: $('#set-dl-dir').value,
      maxConcurrent: parseInt($('#set-concurrent').value),
      speedLimit: $('#set-speed').value,
      preferMp4: $('#set-mp4').checked,
      useCookies: $('#set-cookies').checked,
      cookieBrowser: $('#set-cookie-browser').value,
      cookieSource: $('#set-cookie-source').value,
      privacyMode: $('#set-privacy').checked,
      playSound: $('#set-sound').checked,
      proxy: {
        enabled: $('#set-proxy-enabled').checked,
        type: $('#set-proxy-type').value,
        server: $('#set-proxy-server').value,
        port: $('#set-proxy-port').value,
      },
      licenseServer: {
        enabled: $('#lic-server-enabled').checked,
        url: $('#lic-server-url').value.trim(),
        apiKey: $('#lic-server-key').value.trim(),
      },
    };
    state.config = await window.api.config.set(patch);
    applyTheme(state.config.theme);
    $('#settings-modal').classList.remove('show');
    showToast('设置已保存', 'success');
  });

  // 点击遮罩关闭弹窗
  $('#settings-modal').addEventListener('click', (e) => {
    if (e.target === $('#settings-modal')) {
      $('#settings-modal').classList.remove('show');
    }
  });

  // ===== 浏览器配置检测（不读取登录状态） =====
  $('#set-extract-cookies').addEventListener('click', async () => {
    const browser = $('#set-cookie-browser').value;
    const result = await window.api.cookies.extract({ browser });
    if (result.success) {
      showToast(`已检测到 ${browser} 配置；尚未验证 Cookie 能否读取`, 'success');
    } else {
      showToast(result.error || 'Cookie 检测失败', 'error');
    }
  });

  // ===== 粘贴链接 =====
  $('#btn-paste').addEventListener('click', async () => {
    const text = await window.api.clipboard.read();
    if (text && /^https?:\/\/.+/i.test(text.trim())) {
      $('#url-input').value = text.trim();
      analyzeUrl(text.trim());
    } else {
      showToast('剪贴板中没有有效链接', 'error');
    }
  });

  // 回车解析
  $('#url-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const url = $('#url-input').value.trim();
      if (url) analyzeUrl(url);
    }
  });

  $('#btn-analyze').addEventListener('click', () => {
    const url = $('#url-input').value.trim();
    if (url) analyzeUrl(url);
  });

  // ===== 解析 URL =====
  async function analyzeUrl(url) {
    if (state.isParsing) return;
    const address = httpAddress(url);
    if (!address) {
      showToast('请输入有效的视频链接', 'error');
      return;
    }
    if (isYouTubePlaylist(address)) {
      openBatch({ url, playlist: true });
      return;
    }

    // 一键下载模式：直接按预设参数下载，跳过解析弹窗
    if (state.oneClick.enabled) {
      return startOneClickDownload(url);
    }

    state.isParsing = true;
    state.parseResult = null;
    $('#parse-modal').classList.remove('show');
    $('#parse-error').hidden = true;
    $('#btn-analyze').disabled = true;
    $('#btn-analyze').textContent = '解析中…';
    try {
      const result = await window.api.ytdlp.parse(url);
      if (!result.success) {
        showOperationError(result);
        return;
      }

      renderParsedVideo(url, result.infos[0]);
    } catch {
      showOperationError({ code: 'APP_REQUEST_FAILED', error: '解析请求未完成', action: '请重试；若持续出现，请重新启动软件。' });
    } finally {
      state.isParsing = false;
      $('#btn-analyze').disabled = false;
      $('#btn-analyze').textContent = '解析';
    }
  }

  function renderParsedVideo(url, info) {
    state.parseResult = { url, info };

    // 构建解析结果弹窗
    const content = $('#parse-content');
    content.innerHTML = '';

    // 视频信息
    const videoDiv = document.createElement('div');
    videoDiv.className = 'parse-video-info';
    const thumb = info.thumbnail ? `<img src="${escapeHtml(info.thumbnail)}" onerror="this.style.display='none'">` : '<div style="width:160px;height:90px;background:var(--bg-tertiary);border-radius:4px;"></div>';
    videoDiv.innerHTML = `
      ${thumb}
      <div class="info">
        <div class="title">${escapeHtml(info.title || '未知标题')}</div>
        <div class="meta">时长: ${formatDuration(info.duration)} | 上传者: ${escapeHtml(info.uploader || '--')}</div>
        <div class="meta">站点: ${escapeHtml(info.extractor_key || info.extractor || '--')}</div>
      </div>
    `;
    content.appendChild(videoDiv);

    // 格式选择
    const formatDiv = document.createElement('div');
    formatDiv.className = 'parse-formats';

    // 清晰度选项
    const formats = extractFormatOptions(info);
    const qualityLabel = document.createElement('label');
    qualityLabel.textContent = '选择清晰度/格式:';
    formatDiv.appendChild(qualityLabel);

    const qualitySelect = document.createElement('select');
    qualitySelect.style.width = '100%';
    qualitySelect.style.marginBottom = '12px';
    formats.forEach((f) => {
      const opt = document.createElement('option');
      opt.value = f.value;
      opt.textContent = f.label;
      qualitySelect.appendChild(opt);
    });
    qualitySelect.addEventListener('change', () => {
      state.selectedFormat = qualitySelect.value;
    });
    formatDiv.appendChild(qualitySelect);
    const qualityHint = document.createElement('p');
    qualityHint.className = 'meta';
    qualityHint.textContent = '按所选分辨率下载；需要时合并音视频，文件格式自动匹配。画质不可用时会提示失败。';
    formatDiv.appendChild(qualityHint);

    // 字幕选项
    const subLabel = document.createElement('label');
    subLabel.textContent = '字幕:';
    formatDiv.appendChild(subLabel);

    const subSelect = document.createElement('select');
    subSelect.style.width = '100%';
    subSelect.style.marginBottom = '12px';
    const subOpts = [
      { value: '', label: '不下载字幕' },
      { value: 'all', label: '所有可用字幕' },
      { value: 'zh', label: '简体中文' },
      { value: 'en', label: '英语' },
    ];
    subOpts.forEach((s) => {
      const opt = document.createElement('option');
      opt.value = s.value;
      opt.textContent = s.label;
      subSelect.appendChild(opt);
    });
    subSelect.id = 'parse-subtitle';
    subLabel.htmlFor = subSelect.id;
    formatDiv.appendChild(subSelect);

    content.appendChild(formatDiv);

    state.selectedFormat = formats[0]?.value || '';
    $('#parse-modal').classList.add('show');
  }

  // 暴露给浏览器模块（媒体嗅探面板点击下载时调用）
  window.xgetAnalyzeUrl = analyzeUrl;

  function extractFormatOptions(info) {
    return window.XGetFormats.optionsForInfo(info);
  }

  function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = String(text || '');
    return div.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // ===== 解析弹窗操作 =====
  $('#parse-cancel').addEventListener('click', () => {
    $('#parse-modal').classList.remove('show');
  });

  $('#parse-modal').addEventListener('click', (e) => {
    if (e.target === $('#parse-modal')) {
      $('#parse-modal').classList.remove('show');
    }
  });

  $('#parse-download').addEventListener('click', async () => {
    if (!state.parseResult) return;
    const { url, info } = state.parseResult;
    const subtitleLang = $('#parse-subtitle').value;
    $('#parse-modal').classList.remove('show');
    await startDownload(url, {
      title: info.title || url,
      thumb: info.thumbnail || '',
      duration: info.duration || 0,
      format: state.selectedFormat || 'best',
      subtitleMode: subtitleLang ? 'subtitle' : 'none',
      subtitleLang,
    });
  });

  // ===== 通用下载启动（供解析弹窗/一键下载/批量下载复用） =====
  async function startDownload(url, opts = {}, feedback = true) {
    let result;
    try {
      result = await window.api.download.start({
        url,
        title: opts.title,
        thumb: opts.thumb,
        duration: opts.duration,
        format: opts.format,
        audioOnly: opts.audioOnly || false,
        subtitleMode: opts.subtitleMode || 'none',
        subtitleLang: opts.subtitleLang || 'zh',
        embedThumbnail: opts.embedThumbnail || false,
        playlistPosition: opts.playlistPosition,
      });
    } catch {
      result = { success: false, error: '未能提交下载任务', action: '请重试。' };
    }
    if (feedback) {
      if (result.success) showToast('已加入下载队列', 'success');
      else showOperationError(result, '无法加入队列');
    }
    // 下载状态只使用后台事件。入队响应可能比状态事件更晚到达。
    return result;
  }

  // ===== 一键下载 =====
  function downloadPreset() {
    const oc = state.oneClick;
    return {
      format: oc.format === 'mp3' ? null : window.XGetFormats.normalizeSelector(oc.quality),
      audioOnly: oc.format === 'mp3',
      subtitleMode: oc.subtitleMode,
      subtitleLang: oc.subtitleLang,
      embedThumbnail: oc.cover,
    };
  }

  function startOneClickDownload(url) {
    $('#url-input').value = '';
    return startDownload(url, downloadPreset());
  }

  // 一键下载开关
  $('#btn-oneclick').addEventListener('click', () => {
    if (state.oneClick.enabled) {
      // 关闭
      state.oneClick.enabled = false;
      $('#btn-oneclick').classList.remove('active');
      showToast('已关闭一键下载模式');
    } else {
      // 打开设置弹窗
      $('#oneclick-modal').classList.add('show');
    }
  });

  $('#oc-cancel').addEventListener('click', () => {
    $('#oneclick-modal').classList.remove('show');
  });

  $('#oneclick-modal').addEventListener('click', (e) => {
    if (e.target === $('#oneclick-modal')) {
      $('#oneclick-modal').classList.remove('show');
    }
  });

  $('#oc-save').addEventListener('click', () => {
    state.oneClick = {
      enabled: true,
      quality: $('#oc-quality').value,
      format: $('#oc-format').value,
      subtitleMode: $('#oc-subtitle').value,
      subtitleLang: $('#oc-subtitle-lang').value,
      cover: $('#oc-cover').checked,
    };
    $('#btn-oneclick').classList.add('active');
    $('#oneclick-modal').classList.remove('show');
    showToast('一键下载已开启', 'success');
  });

  // ===== 批量下载 =====
  const batch = {
    rows: [], message: '', version: 0, previewing: false, submitting: false,
    playlistUrl: '', nextOffset: null, omitted: 0,
  };
  const youtubeHosts = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com']);
  const shortYoutubeHosts = new Set(['youtu.be', 'www.youtu.be']);

  function httpAddress(value) {
    if (typeof value !== 'string' || !/^https?:\/\//i.test(value.trim())) return null;
    try {
      const url = new URL(value.trim());
      return url.hostname && !url.username && !url.password ? url : null;
    } catch {
      return null;
    }
  }

  function isYouTubePlaylist(address) {
    return youtubeHosts.has(address.hostname) && address.pathname === '/playlist' && address.searchParams.has('list');
  }

  function videoIdentity(address) {
    let id;
    if (shortYoutubeHosts.has(address.hostname)) {
      id = address.pathname.split('/')[1];
    } else if (youtubeHosts.has(address.hostname)) {
      id = address.pathname === '/watch' ? address.searchParams.get('v')
        : /^\/(?:shorts|embed|live|v)\/([^/]+)/.exec(address.pathname)?.[1];
    }
    if (/^[A-Za-z0-9_-]{11}$/.test(id || '')) return 'youtube:' + id;
    address.hash = '';
    return address.href;
  }

  function pastedLinks(text) {
    const entries = [];
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const matches = Array.from(line.matchAll(/https?:\/\/[^\s"'<>，。；、]*/gi));
      if (!matches.length) entries.push({ url: line });
      for (const match of matches) {
        let [url] = match;
        if (url !== line) {
          url = url.replace(/[.,;]+$/, '');
          if (line[match.index - 1] === '(' && url.endsWith(')')) url = url.slice(0, -1);
        }
        entries.push({ url });
      }
    }
    return entries;
  }

  function batchRows(entries, existing = []) {
    const seen = new Set();
    for (const row of existing) {
      const address = httpAddress(row.url);
      if (address) seen.add(videoIdentity(address));
    }
    let position = 0;
    return entries.map(entry => {
      const address = httpAddress(entry.url);
      let note = '';
      if (!address) note = '不是有效的 HTTP 或 HTTPS 视频链接';
      else if (isYouTubePlaylist(address)) note = '请切换到“展开整个播放列表”';
      else {
        const key = videoIdentity(address);
        if (seen.has(key)) note = '与上方视频重复';
        seen.add(key);
      }
      if (!note) position++;
      return {
        ...entry,
        position: entry.playlistPosition || position,
        note,
        disabled: !!note,
        selected: !note,
      };
    });
  }

  function updateBatchControls() {
    const selected = batch.rows.filter(row => row.selected).length;
    const available = batch.rows.filter(row => !row.disabled).length;
    const summary = $('#batch-summary');
    const counts = batch.rows.length ? '已选 ' + selected + ' 项，可加入 ' + available + ' 项' : '';
    summary.textContent = [batch.message, counts].filter(Boolean).join('。');
    summary.hidden = !summary.textContent;
    $('#batch-inspect').disabled = batch.previewing || batch.submitting;
    $('#batch-more').hidden = batch.nextOffset === null;
    $('#batch-more').disabled = batch.previewing || batch.submitting;
    $('#batch-start').disabled = !selected || batch.previewing || batch.submitting;
    $('#batch-start').textContent = selected ? '加入队列（' + selected + ' 项）' : '加入队列';
    $('#batch-cancel').disabled = batch.submitting;
    $('#batch-scope').disabled = batch.submitting;
    $('#batch-input').disabled = batch.submitting;
    $('#batch-number').disabled = batch.submitting;
  }

  function renderBatchPreview() {
    const list = $('#batch-preview');
    const scrollTop = list.scrollTop;
    list.replaceChildren();
    list.hidden = !batch.rows.length;
    for (const row of batch.rows) {
      const item = createElement('li', 'batch-row');
      const label = createElement('label');
      const checkbox = createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = row.selected;
      checkbox.disabled = row.disabled || batch.submitting;
      checkbox.addEventListener('change', () => {
        row.selected = checkbox.checked;
        updateBatchControls();
      });
      label.append(checkbox, ' ', row.title || row.url || '未识别的链接');
      item.append(label);
      if (row.note) item.append(createElement('small', 'batch-row-note', row.note));
      list.append(item);
    }
    list.scrollTop = scrollTop;
    updateBatchControls();
  }

  function invalidateBatchPreview() {
    batch.version++;
    batch.previewing = false;
    batch.rows = [];
    batch.message = '';
    batch.playlistUrl = '';
    batch.nextOffset = null;
    batch.omitted = 0;
    const playlist = $('#batch-playlist').checked;
    $('#batch-input-label').textContent = playlist ? '粘贴一个播放列表链接' : '粘贴多个视频链接';
    $('#batch-input').placeholder = playlist
      ? 'https://example.com/playlist' : 'https://example.com/video1\nhttps://example.com/video2';
    renderBatchPreview();
  }

  function openBatch({ url, playlist } = {}) {
    if (url) $('#batch-input').value = url;
    $(playlist ? '#batch-playlist' : '#batch-single').checked = true;
    $('#batch-number').checked = false;
    const preset = state.oneClick.enabled
      ? '一键下载预设 · ' + [
        $('#oc-quality').selectedOptions[0]?.textContent,
        $('#oc-format').selectedOptions[0]?.textContent,
        $('#oc-subtitle').selectedOptions[0]?.textContent,
      ].filter(Boolean).join(' · ')
      : '使用自动画质';
    $('#batch-preset').textContent = preset;
    invalidateBatchPreview();
    $('#batch-modal').classList.add('show');
    $('#batch-input').focus();
  }

  function closeBatch() {
    if (batch.submitting) return;
    invalidateBatchPreview();
    $('#batch-modal').classList.remove('show');
    $('#btn-batch').focus();
  }

  $('#btn-batch').addEventListener('click', () => openBatch());
  $('#batch-cancel').addEventListener('click', closeBatch);
  $('#batch-input').addEventListener('input', invalidateBatchPreview);
  $('#batch-scope').addEventListener('change', invalidateBatchPreview);
  $('#batch-modal').addEventListener('click', (event) => {
    if (event.target === $('#batch-modal')) closeBatch();
  });
  $('#batch-modal').addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeBatch();
  });

  $('#batch-inspect').addEventListener('click', () => {
    invalidateBatchPreview();
    const entries = pastedLinks($('#batch-input').value);
    if (!entries.length) {
      batch.message = '请先粘贴链接';
      updateBatchControls();
      return;
    }

    if (!$('#batch-playlist').checked) {
      batch.rows = batchRows(entries);
      renderBatchPreview();
      return;
    }

    if (entries.length !== 1 || !httpAddress(entries[0].url)) {
      batch.message = '请只粘贴一个有效的播放列表链接';
      updateBatchControls();
      return;
    }
    loadPlaylistPage(entries[0].url, 0);
  });

  $('#batch-more').addEventListener('click', () => {
    if (batch.nextOffset === null || batch.previewing || batch.submitting) return;
    loadPlaylistPage(batch.playlistUrl, batch.nextOffset);
  });

  async function loadPlaylistPage(url, offset) {
    const version = batch.version;
    batch.previewing = true;
    batch.message = offset ? '正在读取更多条目…' : '正在读取播放列表…';
    updateBatchControls();

    let result;
    try {
      result = await window.api.download.previewPlaylist(url, offset);
    } catch {
      result = { success: false, error: '读取播放列表失败，请重试' };
    }
    if (version !== batch.version) return;
    batch.previewing = false;

    if (result.success) {
      batch.rows.push(...batchRows(result.items, batch.rows));
      batch.playlistUrl = url;
      batch.nextOffset = Number.isSafeInteger(result.nextOffset) && result.nextOffset > offset ? result.nextOffset : null;
      batch.omitted += result.omitted || 0;
      batch.message = [
        !batch.rows.length && '当前未找到可加入队列的视频',
        batch.omitted > 0 && '有 ' + batch.omitted + ' 项无法预览',
      ].filter(Boolean).join('。');
    } else {
      batch.message = [result.error || '读取播放列表失败', result.action].filter(Boolean).join(' ');
    }
    renderBatchPreview();
  }

  $('#batch-start').addEventListener('click', async () => {
    const rows = batch.rows.filter(row => row.selected);
    if (!rows.length || batch.previewing || batch.submitting) return;
    const preset = state.oneClick.enabled ? downloadPreset() : { format: 'best' };
    const numberFiles = $('#batch-number').checked;
    batch.submitting = true;
    renderBatchPreview();

    let accepted = 0;
    for (const row of rows) {
      const result = await startDownload(row.url, {
        ...preset,
        title: row.title,
        playlistPosition: numberFiles ? row.position : undefined,
      }, false);
      if (result.success) {
        row.note = '已加入队列';
        row.disabled = true;
        row.selected = false;
        accepted++;
      } else {
        row.note = result.error || '无法加入队列';
      }
    }
    batch.submitting = false;
    if (accepted === rows.length) {
      $('#batch-input').value = '';
      closeBatch();
      showToast('已加入 ' + accepted + ' 个下载任务', 'success');
    } else {
      batch.message = '已加入 ' + accepted + ' 项，' + (rows.length - accepted) + ' 项提交失败';
      renderBatchPreview();
    }
  });

  // 暴露给工具包/浏览器等模块
  window.xgetStartDownload = startDownload;
  window.xgetOneClickDownload = startOneClickDownload;

  // ===== 下载列表 =====
  const runningStatuses = new Set(['preparing', 'downloading', 'merging', 'checking']);
  const retryStatuses = new Set(['paused', 'interrupted', 'failed']);
  const artifactKinds = { video: '视频', audio: '音频', subtitle: '字幕', thumbnail: '封面' };
  const reasonLabels = {
    DISK_FULL: '可用存储空间不足',
    FILE_PERMISSION: '没有写入文件的权限',
    MERGE_FAILED: '合并音视频文件失败',
  };
  const downloadRows = new Map();
  const changedDuringLoad = new Set();
  let loadingDownloads = true;
  let renderPending = false;

  window.api.download.onChange(({ kind, task }) => {
    if (!task?.taskId) return;
    if (loadingDownloads) changedDuringLoad.add(task.taskId);
    if (kind === 'remove') {
      state.downloads.delete(task.taskId);
      scheduleDownloadRender();
      return;
    }
    if (kind !== 'upsert') return;
    const previous = state.downloads.get(task.taskId);
    state.downloads.set(task.taskId, task);

    if (previous?.status === task.status && runningStatuses.has(task.status) &&
        (previous.progress !== task.progress || previous.speedBytesPerSecond !== task.speedBytesPerSecond) &&
        downloadRows.has(task.taskId)) {
      updateDownloadProgress(downloadRows.get(task.taskId), task);
      return;
    }
    scheduleDownloadRender();
    if (previous?.status === task.status) return;
    if (task.status === 'completed' && state.config?.playSound) {
      showToast('下载完成 · ' + (task.title || task.url), 'success');
    }
    if (task.status === 'downloading' || task.status === 'failed' || task.status === 'completed') {
      refreshLicenseUI().catch(() => {});
    }
  });

  async function loadDownloads() {
    try {
      for (const task of await window.api.download.list()) {
        if (task?.taskId && !changedDuringLoad.has(task.taskId)) state.downloads.set(task.taskId, task);
      }
    } catch {
      showToast('无法读取下载任务记录', 'error');
    } finally {
      loadingDownloads = false;
      changedDuringLoad.clear();
      scheduleDownloadRender();
    }
  }

  function scheduleDownloadRender() {
    if (renderPending) return;
    renderPending = true;
    requestAnimationFrame(() => {
      renderPending = false;
      renderDownloadList();
    });
  }

  function createElement(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text) element.textContent = text;
    return element;
  }

  function renderDownloadList() {
    const list = $('#dl-list');
    const active = [];
    const waiting = [];
    const retryable = [];
    const completed = [];
    const tasks = Array.from(state.downloads.values()).sort((a, b) => b.createdAt - a.createdAt);
    for (const task of tasks) {
      if (task.status === 'completed') completed.push(task);
      else if (retryStatuses.has(task.status)) retryable.push(task);
      else if (task.status === 'waiting') waiting.push(task);
      else active.push(task);
    }

    downloadRows.clear();
    const contents = document.createDocumentFragment();
    for (const [heading, items] of [
      ['下载队列', active.concat(waiting)], ['待处理', retryable], ['已完成', completed],
    ]) {
      if (!items.length) continue;
      contents.append(createElement('div', 'dl-section-title', heading));
      for (const item of items) contents.append(createDownloadItem(item));
    }
    if (!tasks.length) {
      const empty = createElement('div', 'dl-empty');
      empty.append(createElement('div', 'icon', '📥'), createElement('div', '', loadingDownloads ? '正在读取下载任务…' : '暂无下载任务'));
      contents.append(empty);
    }
    list.replaceChildren(contents);

    $('#stat-waiting').textContent = '排队中 ' + waiting.length;
    $('#stat-downloading').textContent = '处理中 ' + active.length;
    $('#stat-completed').textContent = '已完成 ' + completed.length;
  }

  function taskAction(label, style, action, invoke) {
    const button = createElement('button', style + ' btn-small', label);
    button.type = 'button';
    button.dataset.action = action;
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        const result = await invoke();
        if (result === false || result?.success === false) {
          showToast(result?.error || '无法' + label + '，任务状态可能已经改变', 'error');
        }
      } catch {
        showToast('无法' + label + '，请重试', 'error');
      } finally {
        button.disabled = false;
      }
    });
    return button;
  }

  function createDownloadItem(item) {
    const div = createElement('article', 'dl-item');
    div.dataset.id = item.taskId;
    const info = createElement('div', 'dl-info');
    const title = createElement('div', 'dl-title', item.title || item.url || '下载任务');
    title.title = title.textContent;
    const thumbnail = createElement('div', 'dl-thumb dl-thumb-placeholder');
    const thumbnailAddress = httpAddress(item.thumb);
    if (thumbnailAddress) {
      const image = createElement('img', 'dl-thumb');
      image.alt = '';
      image.loading = 'lazy';
      image.addEventListener('error', () => { thumbnail.textContent = '📹'; });
      image.src = thumbnailAddress.href;
      thumbnail.append(image);
    } else thumbnail.textContent = '📹';

    const meta = createElement('div', 'dl-meta');
    meta.append(createElement('span', 'dl-status ' + item.status, formatStatus(item.status)));
    if (item.duration) meta.append(createElement('span', '', formatDuration(item.duration)));
    const percent = createElement('span', 'dl-percent');
    meta.append(percent);
    if (item.status === 'downloading') meta.append(createElement('span', 'dl-speed'));
    info.append(title, meta);

    if (runningStatuses.has(item.status)) {
      const bar = createElement('div', 'dl-progress-bar');
      bar.append(createElement('div', 'dl-progress-fill'));
      info.append(bar);
    }

    const failureMessages = [item.error || reasonLabels[item.reason], item.action].filter(Boolean);
    if (failureMessages.length || item.code) {
      const details = createElement('div', 'dl-detail dl-detail-error');
      for (const message of failureMessages) details.append(createElement('div', '', message));
      if (item.code) details.append(createElement('div', '', '错误编号 ' + item.code));
      info.append(details);
    }
    if (item.notice) info.append(createElement('p', 'dl-detail', item.notice));
    if (retryStatuses.has(item.status)) {
      info.append(createElement('p', 'dl-detail', '重试会从头下载。'));
    }

    if (item.artifacts?.length) {
      const artifacts = createElement('ul', 'dl-artifacts');
      item.artifacts.forEach((artifact, index) => {
        const row = createElement('li', 'dl-artifact');
        const name = artifact.path.split(/[\\/]/).pop();
        const format = [artifactKinds[artifact.kind] || '文件', artifact.height && artifact.height + 'p', artifact.format?.toUpperCase()]
          .filter(Boolean).join(' · ');
        const filename = createElement('span', '', name + ' · ' + format);
        filename.title = artifact.path;
        row.append(taskAction('定位文件', 'btn-default', 'locate', () => window.api.download.locate(item.taskId, index)), filename);
        artifacts.append(row);
      });
      info.append(artifacts);
    }

    const actions = createElement('div', 'dl-actions');
    const canPause = item.status === 'waiting' || runningStatuses.has(item.status);
    if (canPause) actions.append(taskAction('暂停', 'btn-default', 'pause', () => window.api.download.pause(item.taskId)));
    if (retryStatuses.has(item.status)) {
      actions.append(taskAction('重新下载', 'btn-success', 'retry', () => window.api.download.retry(item.taskId)));
    }
    if (item.licenseBlocked || /^(?:BROWSER_|SESSION_REAUTH_REQUIRED$)/.test(item.code || '')) {
      actions.append(taskAction('打开设置', 'btn-default', 'settings', openSettings));
    }
    actions.append(taskAction(canPause ? '取消任务' : '移除记录', 'btn-danger', 'remove', () => window.api.download.remove(item.taskId)));
    info.append(actions);
    div.append(thumbnail, info);
    downloadRows.set(item.taskId, div);
    updateDownloadProgress(div, item);
    return div;
  }

  function formatDownloadSpeed(bytesPerSecond) {
    if (!Number.isFinite(bytesPerSecond) || bytesPerSecond < 0) return '';
    let value = bytesPerSecond / 1024;
    if (value > 0 && value < 0.01) return '<0.01 KB/s';
    for (const unit of ['KB/s', 'MB/s', 'GB/s']) {
      const rounded = Number(value.toFixed(2));
      if (rounded < 1024 || unit === 'GB/s') return rounded + ' ' + unit;
      value /= 1024;
    }
  }

  function updateDownloadProgress(row, { progress: percent, speedBytesPerSecond }) {
    const progress = Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0;
    const fill = row.querySelector('.dl-progress-fill');
    if (fill) fill.style.width = progress + '%';
    row.querySelector('.dl-percent').textContent = fill && progress > 0 ? progress.toFixed(1) + '%' : '';
    const speed = row.querySelector('.dl-speed');
    if (speed) speed.textContent = formatDownloadSpeed(speedBytesPerSecond);
  }


  // ===== 工具检测（启动时） =====
  async function checkTools() {
    const tools = await window.api.tools.check();
    if (!tools.ytDlp || !tools.node) {
      showOperationError({ code: !tools.ytDlp ? 'TOOL_MISSING' : 'RUNTIME_MISSING', error: '缺少视频解析组件', action: '请重新安装完整安装包；源码运行请先执行运行组件准备步骤。' });
    }
  }

  // ===== 初始化 =====
  document.addEventListener('DOMContentLoaded', async () => {
    loadDownloads();
    await loadConfig();
    checkTools();
    refreshLicenseUI();
  });
})();
