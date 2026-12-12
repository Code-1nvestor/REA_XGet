/**
 * XGet Clone - 渲染进程应用逻辑
 * 包含：标签切换、下载管理器核心、解析弹窗、设置管理
 */
(function () {
  'use strict';

  // ===== 状态管理 =====
  const state = {
    config: null,
    downloads: [],
    removed: new Set(),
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
      playlistIndex: false,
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
      waiting: '等待中', analyzing: '分析中', downloading: '下载中',
      merging: '合并中', checking: '校验中', completed: '已完成', failed: '失败', paused: '已暂停',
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
    $('#set-dl-dir').value = state.config.downloadDir;
    $('#set-concurrent').value = String(state.config.maxConcurrent);
    $('#set-speed').value = state.config.speedLimit;
    $('#set-mp4').checked = state.config.preferMp4;
    $('#set-cookies').checked = state.config.useCookies;
    $('#set-cookie-browser').value = state.config.cookieBrowser;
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
  }
  window.openSettings = openSettings;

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
      downloadDir: $('#set-dl-dir').value,
      maxConcurrent: parseInt($('#set-concurrent').value),
      speedLimit: $('#set-speed').value,
      preferMp4: $('#set-mp4').checked,
      useCookies: $('#set-cookies').checked,
      cookieBrowser: $('#set-cookie-browser').value,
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
    try {
      state.config = await window.api.config.set(patch);
      $('#lic-server-key').value = state.config.licenseServer.apiKey;
    } catch {
      showToast('设置未保存，请检查目录、代理及验证服务器设置', 'error');
      return;
    }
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
    if (!/^https?:\/\/.+/i.test(url)) {
      showToast('请输入有效的视频链接', 'error');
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
    videoDiv.innerHTML = `
      <div class="info">
        <div class="title"></div>
        <div class="meta"></div>
        <div class="meta"></div>
      </div>
    `;
    videoDiv.prepend(thumbnail(info.thumbnail));
    videoDiv.querySelector('.title').textContent = info.title || '未知标题';
    const [details, site] = videoDiv.querySelectorAll('.meta');
    details.textContent = `时长: ${formatDuration(info.duration)} | 上传者: ${info.uploader || '--'}`;
    site.textContent = '站点: ' + (info.extractor_key || info.extractor || '--');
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
    subSelect.id = 'parse-subtitle';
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

  function safeThumbnailUrl(value) {
    if (!value) return '';
    try {
      const url = new URL(value);
      if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.href;
    } catch { /* 缩略图可缺省 */ }
    return '';
  }

  function thumbnail(value, inList = false) {
    const fallback = document.createElement('div');
    if (inList) {
      fallback.className = 'dl-thumb';
      fallback.style.cssText = 'display:flex;align-items:center;justify-content:center';
      fallback.textContent = '📹';
    } else {
      fallback.style.cssText = 'width:160px;height:90px;background:var(--bg-tertiary);border-radius:4px';
    }
    const src = safeThumbnailUrl(value);
    if (!src) return fallback;
    const image = document.createElement('img');
    if (inList) image.className = 'dl-thumb';
    image.alt = '';
    image.referrerPolicy = 'no-referrer';
    image.addEventListener('error', () => image.replaceWith(fallback), { once: true });
    image.src = src;
    return image;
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
  async function startDownload(url, opts = {}) {
    const options = {
      url,
      title: opts.title || url,
      thumb: safeThumbnailUrl(opts.thumb),
      duration: Number(opts.duration) || 0,
      format: opts.format || 'best',
      audioOnly: opts.audioOnly || false,
      subtitleMode: opts.subtitleMode || 'none',
      subtitleLang: opts.subtitleLang || 'zh',
      embedThumbnail: opts.embedThumbnail || false,
      playlistIndex: opts.playlistIndex || false,
    };
    const result = await window.api.download.start(options).catch(() => ({
      success: false, code: 'APP_REQUEST_FAILED', error: '下载请求未完成',
    }));
    if (result.success) {
      if (applyDownload(result.task)) renderDownloadList();
      refreshLicenseUI();
    } else {
      showOperationError(result, '下载启动失败');
      if (result.licenseBlocked) setTimeout(openSettings, 600);
    }
    return result;
  }

  // ===== 一键下载 =====
  function startOneClickDownload(url) {
    const oc = state.oneClick;
    const pending = startDownload(url, {
      format: oc.format === 'mp3' ? null : window.XGetFormats.normalizeSelector(oc.quality),
      audioOnly: oc.format === 'mp3',
      subtitleMode: oc.subtitleMode,
      subtitleLang: oc.subtitleLang,
      embedThumbnail: oc.cover,
      playlistIndex: oc.playlistIndex,
    });
    $('#url-input').value = '';
    return pending;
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
      playlistIndex: $('#oc-playlist-index').checked,
    };
    $('#btn-oneclick').classList.add('active');
    $('#oneclick-modal').classList.remove('show');
    showToast('一键下载已开启', 'success');
  });

  // ===== 批量下载 =====
  $('#btn-batch').addEventListener('click', () => {
    $('#batch-modal').classList.add('show');
    $('#batch-input').focus();
  });

  $('#batch-cancel').addEventListener('click', () => {
    $('#batch-modal').classList.remove('show');
  });

  $('#batch-modal').addEventListener('click', (e) => {
    if (e.target === $('#batch-modal')) {
      $('#batch-modal').classList.remove('show');
    }
  });

  $('#batch-start').addEventListener('click', () => {
    const text = $('#batch-input').value;
    // 提取所有 URL（按行或从整段文本中正则提取）
    const urls = [];
    const seen = new Set();
    const urlRe = /https?:\/\/[^\s"'<>]+/gi;
    let m;
    while ((m = urlRe.exec(text)) !== null) {
      const u = m[0].replace(/[.,;，。；]+$/, '');
      if (!seen.has(u)) {
        seen.add(u);
        urls.push(u);
      }
    }
    if (urls.length === 0) {
      showToast('未识别到有效链接', 'error');
      return;
    }

    $('#batch-modal').classList.remove('show');
    $('#batch-input').value = '';

    // 由主进程排队和限流，避免点“全部暂停”后还有定时器继续提交。
    for (const url of urls) {
      if (state.oneClick.enabled) startOneClickDownload(url);
      else startDownload(url);
    }
    showToast(`已提交 ${urls.length} 个下载任务`, 'success');
  });

  window.xgetStartDownload = startDownload;
  window.xgetOneClickDownload = startOneClickDownload;

  // start/list 的响应可能比状态事件晚到，主进程的修订号决定顺序。
  function applyDownload(task) {
    if (state.removed.has(task.taskId)) return false;
    const item = state.downloads.find(d => d.taskId === task.taskId);
    if (item && item.revision >= task.revision) return false;
    if (item) Object.assign(item, { error: '' }, task);
    else state.downloads.unshift({ ...task });
    return true;
  }

  window.api.download.onProgress(({ taskId, percent }) => {
    const item = state.downloads.find(d => d.taskId === taskId);
    if (!item || !['downloading', 'merging'].includes(item.status)) return;
    item.progress = percent;
    const row = $(`.dl-item[data-id="${CSS.escape(taskId)}"]`);
    if (!row) return;
    row.querySelector('.dl-progress-fill').style.width = percent + '%';
    row.querySelector('.dl-percent').textContent = percent.toFixed(1) + '%';
  });

  window.api.download.onStatus(task => {
    if (!applyDownload(task)) return;
    renderDownloadList();
    if (task.status === 'completed' && state.config?.playSound) {
      showToast('下载完成: ' + task.options.title, 'success');
    } else if (task.status === 'failed') {
      showOperationError(task, '下载失败');
    }
  });

  // ===== 下载列表渲染 =====
  function renderDownloadList() {
    const list = $('#dl-list');
    list.innerHTML = '';

    if (state.downloads.length === 0) {
      list.innerHTML = `
        <div class="dl-empty">
          <div class="icon">📥</div>
          <div>暂无下载任务</div>
          <div style="font-size:12px;margin-top:8px;">粘贴视频链接后点击"解析"开始下载</div>
        </div>
      `;
      updateStats();
      return;
    }

    // 进行中的任务
    const active = state.downloads.filter((d) =>
      ['waiting', 'analyzing', 'downloading', 'merging', 'checking', 'paused'].includes(d.status)
    );
    const finished = state.downloads.filter((d) =>
      ['completed', 'failed'].includes(d.status)
    );

    if (active.length > 0) {
      const title = document.createElement('div');
      title.className = 'dl-section-title';
      title.textContent = '下载中';
      list.appendChild(title);
      active.forEach((item) => list.appendChild(createDownloadItem(item)));
    }

    if (finished.length > 0) {
      const title = document.createElement('div');
      title.className = 'dl-section-title';
      title.textContent = '已结束';
      list.appendChild(title);
      finished.forEach((item) => list.appendChild(createDownloadItem(item)));
    }

    updateStats();
  }

  function createDownloadItem(item) {
    const div = document.createElement('div');
    div.className = 'dl-item';
    const { taskId, options, status, progress } = item;
    div.dataset.id = taskId;
    div.innerHTML = `
      <div class="dl-info">
        <div class="dl-title"></div>
        <div class="dl-meta">
          <span>⏱ ${formatDuration(options.duration)}</span>
          <span class="dl-status"></span>
          <span class="dl-percent"></span>
        </div>
        <div class="dl-progress-bar"><div class="dl-progress-fill"></div></div>
        <div class="dl-actions">
          ${['waiting', 'downloading', 'merging', 'checking'].includes(status) ? '<button class="btn-default btn-small" data-action="pause">暂停</button>' : ''}
          ${status === 'paused' ? '<button class="btn-success btn-small" data-action="resume">恢复</button>' : ''}
          ${status === 'failed' ? '<button class="btn-success btn-small" data-action="retry">重试</button>' : ''}
          ${status === 'completed' ? '<button class="btn-default btn-small" data-action="open">打开目录</button>' : ''}
          <button class="btn-danger btn-small" data-action="remove">移除</button>
        </div>
      </div>
    `;
    div.prepend(thumbnail(options.thumb, true));
    const title = div.querySelector('.dl-title');
    title.title = title.textContent = options.title || options.url;
    const badge = div.querySelector('.dl-status');
    badge.classList.add(status);
    badge.textContent = formatStatus(status);
    badge.title = item.error || '';
    const fill = div.querySelector('.dl-progress-fill');
    fill.classList.add(status);
    fill.style.width = progress + '%';
    if (progress > 0 && progress < 100) {
      div.querySelector('.dl-percent').textContent = progress.toFixed(1) + '%';
    }
    div.querySelectorAll('button[data-action]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const action = btn.dataset.action;
        btn.disabled = true;
        try {
          if (action === 'open') {
            await window.api.shell.openPath(options.downloadDir);
          } else if (action === 'remove') {
            if (await window.api.download.remove(taskId)) {
              state.removed.add(taskId);
              state.downloads = state.downloads.filter(d => d.taskId !== taskId);
              renderDownloadList();
            }
          } else {
            await window.api.download[action](taskId);
          }
        } catch {
          showToast('下载操作失败，请重试', 'error');
        } finally { btn.disabled = false; }
      });
    });
    return div;
  }

  function updateStats() {
    const active = state.downloads.filter(d => ['downloading', 'merging', 'checking'].includes(d.status)).length;
    const completed = state.downloads.filter((d) => d.status === 'completed').length;
    $('#stat-downloading').textContent = `下载中: ${active}`;
    $('#stat-completed').textContent = `已完成: ${completed}`;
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
    await loadConfig();
    try {
      const tasks = await window.api.download.list();
      tasks.forEach(applyDownload);
      renderDownloadList();
    } catch {
      showOperationError({ error: '下载列表读取失败' }, '恢复任务失败');
    }
    checkTools();
    refreshLicenseUI();
  });
})();
