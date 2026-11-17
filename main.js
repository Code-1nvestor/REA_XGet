/**
 * XGet Clone - Electron 主进程
 * 职责：窗口创建、IPC 通信、子进程管理（yt-dlp/ffmpeg）、配置持久化
 */
const { app, BrowserWindow, ipcMain, clipboard, dialog, shell, Menu, Tray } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { spawn } = require('child_process');

// ---------- Cookie 模块 ----------
const cookieModule = require('./src/main/cookies');
const ytdlp = require('./src/main/ytdlp');
const formatSelection = require('./src/shared/format-selection');
const { BrowserBridge } = require('./src/main/browser-bridge');
const { attachEditMenu } = require('./src/main/edit-menu');
const { createOperationLog, diagnosticReason } = require('./src/main/operation-log');
// ---------- 转换器 / 浏览器嗅探模块 ----------
const converterModule = require('./src/main/converter');
const browserModule = require('./src/main/browser');
// ---------- 辅助工具模块 ----------
const toolsModule = require('./src/main/tools');
// ---------- 授权 / 付费模块 ----------
const licenseModule = require('./src/main/license');

// ---------- 路径与配置 ----------
// 用 app.isPackaged 判断运行模式（比 argv 可靠）：
//   开发模式（electron.exe . / start.bat）→ 项目根\resources
//   打包后（XGet Clone.exe）→ 安装目录\resources
const isDev = !app.isPackaged;
const RESOURCES_DIR = isDev
  ? path.join(__dirname, 'resources')
  : path.join(process.resourcesPath, 'resources');

// 工具可执行文件路径
const TOOLS = {
  node: path.join(RESOURCES_DIR, process.platform === 'win32' ? 'node.exe' : 'node'),
  ytDlp: path.join(RESOURCES_DIR, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'),
  ffmpeg: path.join(RESOURCES_DIR, 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'),
  ffprobe: path.join(RESOURCES_DIR, 'ffmpeg', process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'),
  aria2c: path.join(RESOURCES_DIR, process.platform === 'win32' ? 'aria2c.exe' : 'aria2c'),
};

// 以下变量在 app ready 后初始化
let APP_DATA_DIR = '';
let CONFIG_FILE = '';

// 默认配置（downloadDir / cacheDir 延迟填充）
const DEFAULT_CONFIG = {
  language: 'zh',
  theme: 'white',
  closeBehavior: 'quit',
  downloadDir: '',   // app ready 后填充
  cacheDir: '',      // app ready 后填充
  maxConcurrent: 3,
  speedLimit: 'unlimited',
  useCookies: false,   // 用户主动开启并授权后才读取登录状态
  cookieBrowser: 'chrome',
  cookieSource: 'extension',
  proxy: { enabled: false, type: 'http', server: '127.0.0.1', port: '' },
  preferMp4: true,
  convertToMp3: false,
  autoUpdate: true,
  privacyMode: false,
  playSound: true,
  // 在线验证服务器（留空 = 纯本地验证；填上 = 自动启用在线验证）
  licenseServer: {
    enabled: false,   // 是否启用在线验证
    url: '',          // 验证接口地址，如 https://your-domain.com/api/verify
    apiKey: '',       // 服务器 API 密钥（可选，防接口被滥用）
  },
};

let mainWindow = null;
let tray = null;
let trayIcon = null;
let isQuitting = false;
let config = { ...DEFAULT_CONFIG };
let browserBridge = null;
let operationLog = () => {};
const browserParses = new Set();
function revokeBrowserJobs() {
  for (const controller of browserParses) controller.abort();
  for (const task of downloadTasks.values()) if (task.browserAuth && ['downloading', 'merging'].includes(task.status)) { task.authRevoked = true; task.proc.kill('SIGKILL'); }
}
async function browserCookieProvider(url) {
  if (!browserBridge || !ytdlp.usesExtension(config)) throw Object.assign(new Error('SESSION_REAUTH_REQUIRED'), { code: 'SESSION_REAUTH_REQUIRED' });
  const cookies = await browserBridge.requestCookies(url);
  if (!ytdlp.usesExtension(config) || !browserBridge.authorized) throw Object.assign(new Error('SESSION_REAUTH_REQUIRED'), { code: 'SESSION_REAUTH_REQUIRED' });
  return cookies;
}
function trustedMainFrame(event) {
  return !!event.senderFrame && event.sender === mainWindow?.webContents && event.senderFrame === mainWindow?.webContents.mainFrame && event.senderFrame.url === pathToFileURL(path.join(__dirname, 'src/renderer/index.html')).href;
}
for (const operation of ['status', 'install', 'openFolder', 'revoke']) {
  ipcMain.handle(`browserAuth:${operation}`, async event => {
    if (!trustedMainFrame(event)) return { success: false, error: '不允许此窗口操作浏览器授权。' };
    try {
      if (!browserBridge) return ytdlp.failure('BROWSER_SETUP_FAILED');
      if (operation === 'status') return browserBridge.status();
      if (operation === 'install') return await browserBridge.install();
      if (operation === 'openFolder') {
        const error = await shell.openPath(path.join(RESOURCES_DIR, 'chrome-extension'));
        return error ? ytdlp.failure('BROWSER_SETUP_FAILED') : { success: true };
      }
      browserBridge.revoke(); return { success: true };
    } catch { return ytdlp.failure('BROWSER_SETUP_FAILED'); }
  });
}

// ---------- 配置管理 ----------
function ensureDataDir() {
  // 防御：确保路径非空
  if (!APP_DATA_DIR || !config.cacheDir || !config.downloadDir) {
    console.warn('ensureDataDir: paths not ready yet, skipping');
    return;
  }
  if (!fs.existsSync(APP_DATA_DIR)) {
    fs.mkdirSync(APP_DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(config.cacheDir)) {
    fs.mkdirSync(config.cacheDir, { recursive: true });
  }
  if (!fs.existsSync(config.downloadDir)) {
    fs.mkdirSync(config.downloadDir, { recursive: true });
  }
}

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const raw = fs.readFileSync(CONFIG_FILE, 'utf-8');
      const saved = JSON.parse(raw);
      // 合并但不让空值覆盖默认路径
      config = { ...DEFAULT_CONFIG, ...saved };
      config.closeBehavior = saved.closeBehavior === 'tray' ? 'tray' : 'quit';
      if (!config.downloadDir) config.downloadDir = DEFAULT_CONFIG.downloadDir;
      if (!config.cacheDir) config.cacheDir = DEFAULT_CONFIG.cacheDir;
    }
  } catch (e) {
    console.error('Config load failed:', e);
  }
}

function saveConfig() {
  try {
    ensureDataDir();
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf-8');
  } catch (e) {
    console.error('Config save failed:', e);
  }
}

// ---------- 窗口创建 ----------
function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function destroyTray() {
  tray?.destroy();
  tray = null;
}

function ensureTray() {
  if (tray) return true;
  if (!trayIcon || trayIcon.isEmpty()) return false;
  try {
    tray = new Tray(trayIcon);
    tray.setToolTip('XGet Clone');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开主窗口', click: showMainWindow },
      { label: '退出软件', click: () => app.quit() },
    ]));
    tray.on('click', showMainWindow);
    return true;
  } catch {
    destroyTray();
    return false;
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: 'XGet Clone',
    icon: path.join(__dirname, 'src', 'renderer', 'assets', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true, // 启用 <webview> 内嵌浏览器
    },
  });

  attachEditMenu(mainWindow, pathToFileURL(path.join(__dirname, 'src/renderer/index.html')).href);
  mainWindow.loadFile(path.join(__dirname, 'src', 'renderer', 'index.html'));

  if (isDev) {
    mainWindow.webContents.openDevTools();
  }

  mainWindow.on('close', event => {
    if (isQuitting || config.closeBehavior !== 'tray') return;
    event.preventDefault();
    if (ensureTray()) mainWindow.hide();
    else mainWindow.minimize();
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
    // Closing the main window in exit mode must also close an open floating ball.
    if (!isQuitting) floatBallWindow?.close();
  });
}

// ---------- IPC: 配置 ----------
ipcMain.handle('config:get', () => config);

ipcMain.handle('config:set', (event, patch) => {
  const wasExtension = ytdlp.usesExtension(config);
  config = { ...config, ...patch };
  if (config.closeBehavior !== 'tray') {
    config.closeBehavior = 'quit';
    destroyTray();
  }
  // 嵌套对象合并（如 proxy）
  if (patch.proxy) {
    config.proxy = { ...DEFAULT_CONFIG.proxy, ...config.proxy, ...patch.proxy };
  }
  if (patch.licenseServer) {
    config.licenseServer = { ...DEFAULT_CONFIG.licenseServer, ...config.licenseServer, ...patch.licenseServer };
  }
  if (wasExtension && !ytdlp.usesExtension(config)) browserBridge?.revoke();
  saveConfig();
  ensureDataDir();
  return config;
});

ipcMain.handle('config:chooseDir', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'createDirectory'],
  });
  if (!result.canceled && result.filePaths.length > 0) {
    return result.filePaths[0];
  }
  return null;
});

// ---------- IPC: 剪贴板 ----------
ipcMain.handle('clipboard:read', () => {
  return clipboard.readText();
});

ipcMain.handle('clipboard:hasUrl', () => {
  const text = clipboard.readText().trim();
  return /^https?:\/\/.+/i.test(text);
});

// ---------- IPC: 打开目录 ----------
ipcMain.handle('shell:openPath', (event, p) => {
  shell.openPath(p);
});

ipcMain.handle('shell:showItemInFolder', (event, p) => {
  shell.showItemInFolder(p);
});

// ---------- IPC: yt-dlp 解析 ----------
// Cookie failures remain visible; never silently retry as an anonymous user.
ipcMain.handle('ytdlp:parse', async (event, url) => {
  const jobConfig = { ...config, proxy: { ...config.proxy } };
  if (ytdlp.usesExtension(jobConfig) && !trustedMainFrame(event)) return ytdlp.failure('BROWSER_AUTH_INVALID');
  const controller = ytdlp.usesExtension(jobConfig) ? new AbortController() : null;
  if (controller) browserParses.add(controller);
  try {
    const result = await ytdlp.parse(url, jobConfig, TOOLS, { cookieProvider: browserCookieProvider, signal: controller?.signal });
    if (result.code === 'SESSION_REAUTH_REQUIRED') browserBridge?.invalidate();
    if (!result.success) {
      toolsModule.log('warn', '解析失败: ' + result.code);
      operationLog('parse', result.code);
    }
    return result;
  } finally { if (controller) browserParses.delete(controller); }
});

// ---------- IPC: 下载管理 ----------
// 下载任务映射：id -> { proc, info, status, progress }
const downloadTasks = new Map();
let taskCounter = 0;

// 字幕语言映射（yt-dlp 的 --sub-langs 参数）
const SUB_LANGS = {
  all: 'all',
  zh: 'zh.*',
  en: 'en.*',
  fr: 'fr.*',
  de: 'de.*',
  ja: 'ja.*',
  ko: 'ko.*',
  es: 'es.*',
};

ipcMain.handle('download:start', async (event, opts) => {
  const {
    url, format, outputPath,
    audioOnly = false,        // 仅下载音频并转 MP3
    subtitleMode = 'none',    // none | subtitle | only-subtitle | auto
    subtitleLang = 'zh',      // 字幕语言
    embedThumbnail = false,   // 嵌入封面
    playlistIndex = false,    // 播放列表文件名加数字索引
  } = opts;
  const jobConfig = { ...config, proxy: { ...config.proxy } };
  if (ytdlp.usesExtension(jobConfig) && !trustedMainFrame(event)) return ytdlp.failure('BROWSER_AUTH_INVALID');
  const invalid = ytdlp.validate(url, jobConfig, TOOLS);
  if (invalid) return invalid;
  let selectedFormat;
  try { selectedFormat = subtitleMode === 'only-subtitle' ? 'best' : formatSelection.normalizeSelector(format, audioOnly); }
  catch { return ytdlp.failure('FORMAT_UNAVAILABLE'); }
  const needsMerge = subtitleMode !== 'only-subtitle' && !audioOnly && selectedFormat.includes('+');
  if (subtitleMode !== 'only-subtitle' && (audioOnly || needsMerge) && !fs.existsSync(TOOLS.ffmpeg)) {
    return ytdlp.failure('FFMPEG_MISSING');
  }

  // 在线校验当前授权（若配置了在线验证服务器，可远程吊销/更新档位）
  if (config.licenseServer && config.licenseServer.enabled && config.licenseServer.url) {
    await licenseModule.refreshOnline(config.licenseServer);
  }

  // 授权检查（免费版：每日下载次数限制）
  const check = licenseModule.canDownload();
  if (!check.allowed) {
    toolsModule.log('warn', `下载被拒绝: ${check.reason}`);
    return { success: false, error: check.reason, licenseBlocked: true };
  }

  let preparedContext;
  let cookieFile;
  if (ytdlp.usesExtension(jobConfig)) {
    try {
      preparedContext = ytdlp.createContext();
      cookieFile = await ytdlp.prepareCookies(preparedContext, url, jobConfig, browserCookieProvider);
    } catch (error) {
      try { preparedContext?.cleanup(); } catch { toolsModule.log('warn', 'TEMP_CLEANUP_FAILED'); }
      const result = ytdlp.classifyError(error, '', jobConfig);
      operationLog('download', result.code, diagnosticReason(error, ''));
      if (result.code === 'SESSION_REAUTH_REQUIRED') browserBridge?.invalidate();
      return result;
    }
  }

  return new Promise((resolve) => {
    const taskId = `task_${++taskCounter}`;
    let context;
    try { context = preparedContext || ytdlp.createContext(); }
    catch (error) { resolve(ytdlp.classifyError(error)); return; }

    // 免费版：计入每日下载次数
    if (licenseModule.getLevel() === licenseModule.LEVELS.FREE) {
      licenseModule.incrementDailyCount();
    }

    // 输出模板（播放列表时文件名加数字索引）
    // Keep different resolutions separate so an old 1080p file cannot satisfy a new 4K request.
    const filename = audioOnly || selectedFormat === 'bestaudio'
      ? '%(title)s [%(id)s] [audio].%(ext)s'
      : '%(title)s [%(id)s] [%(height)sp].%(ext)s';
    let outputTemplate = outputPath || path.join(config.downloadDir, filename);
    if (playlistIndex) {
      const dir = path.dirname(outputTemplate);
      const base = path.basename(outputTemplate);
      outputTemplate = path.join(dir, `%(playlist_index)s.${base}`);
    }

    // Parsing and downloading share runtime, proxy and Cookie policy.
    function buildDownloadArgs() {
      const args = [...ytdlp.commonArgs(jobConfig, TOOLS, cookieFile), '--newline', '--progress', '--no-part', '-o', outputTemplate];
      args.push('-f', selectedFormat);
      if (needsMerge) args.push('--merge-output-format', jobConfig.preferMp4 ? 'mp4/mkv' : 'mkv');

      // 音频模式：抽取音频并转 MP3
      if (audioOnly) {
        args.push('-x', '--audio-format', 'mp3', '--audio-quality', '0');
      }

      // 字幕
      if (subtitleMode === 'only-subtitle') {
        args.push('--skip-download', '--write-subs');
        args.push('--sub-langs', SUB_LANGS[subtitleLang] || subtitleLang);
      } else if (subtitleMode === 'subtitle') {
        args.push('--write-subs');
        args.push('--sub-langs', SUB_LANGS[subtitleLang] || subtitleLang);
      } else if (subtitleMode === 'auto') {
        args.push('--write-auto-subs');
        args.push('--sub-langs', SUB_LANGS[subtitleLang] || subtitleLang);
      }

      // 嵌入封面
      if (embedThumbnail) {
        args.push('--embed-thumbnail');
      }

      // Match parsing's single-video scope unless the user explicitly selected a playlist.
      args.push(playlistIndex ? '--yes-playlist' : '--no-playlist');

      // 速度限制
      if (config.speedLimit !== 'unlimited') {
        args.push('--limit-rate', config.speedLimit);
      }
      args.push('--', url);
      return args;
    }

    let proc;
    try {
      proc = spawn(TOOLS.ytDlp, buildDownloadArgs(), { cwd: config.downloadDir, env: context.env, windowsHide: true });
    } catch (error) {
      try { context.cleanup(); } catch { toolsModule.log('warn', 'TEMP_CLEANUP_FAILED'); }
      resolve(ytdlp.classifyError(error));
      return;
    }
    downloadTasks.set(taskId, { proc, browserAuth: ytdlp.usesExtension(jobConfig), status: 'downloading', progress: 0, url, format: selectedFormat, stderrBuf: '' });
    proc.once('spawn', () => resolve({ success: true, taskId }));
    proc.once('error', error => {
      const task = downloadTasks.get(taskId);
      if (task) task.startError = error;
      resolve(ytdlp.classifyError(error, '', jobConfig));
    });
    toolsModule.log('info', '开始下载: ' + taskId);
    operationLog('download', 'STARTED');

    // 进度解析（yt-dlp 输出 [download] xx.x% ...）
    proc.stdout.on('data', (data) => {
      const text = data.toString();
      const match = text.match(/\[download\]\s+([\d.]+)%/);
      if (match && mainWindow) {
        const percent = parseFloat(match[1]);
        const task = downloadTasks.get(taskId);
        if (!task) return;
        task.progress = percent;
        mainWindow.webContents.send('download:progress', { taskId, percent });
      }
      // 状态切换检测
      if (text.includes('[download]') && downloadTasks.get(taskId)?.status === 'downloading') {
        // 正常下载中
      } else if (text.includes('Merging') || text.includes('[Merger]')) {
        const task = downloadTasks.get(taskId);
        if (!task) return;
        task.status = 'merging';
        mainWindow?.webContents.send('download:status', { taskId, status: 'merging' });
      }
    });

    proc.stderr.on('data', (data) => {
      const text = data.toString();
      const task = downloadTasks.get(taskId);
      if (task) {
        const diagnostics = task.stderrBuf + text;
        task.sessionExpired = task.sessionExpired || ytdlp.isSessionExpired(diagnostics);
        task.stderrBuf = diagnostics.slice(-4000);
      }
      // Raw stderr stays in memory: it may contain account or proxy details.
    });

    proc.on('close', (code) => {
      try { context.cleanup(); } catch { toolsModule.log('warn', 'TEMP_CLEANUP_FAILED'); }
      const task = downloadTasks.get(taskId);
      if (!task) return;
      const error = task.authRevoked ? ytdlp.failure('BROWSER_AUTH_REVOKED') : code === 0 ? null
        : task.sessionExpired && ytdlp.usesExtension(jobConfig) ? ytdlp.failure('SESSION_REAUTH_REQUIRED') : ytdlp.classifyError(task.startError, task.stderrBuf, jobConfig);
      operationLog('download', error?.code || 'COMPLETED', task.sessionExpired ? 'SESSION_EXPIRED' : error ? diagnosticReason(task.startError, task.stderrBuf) : 'NONE', code);
      if (error?.code === 'SESSION_REAUTH_REQUIRED') browserBridge?.invalidate();
      task.stderrBuf = '';
      task.status = !error ? 'completed' : 'failed';
      if (mainWindow) {
        mainWindow.webContents.send('download:status', { taskId, status: task.status, exitCode: code, ...(error || {}) });
        if (code === 0) mainWindow.webContents.send('download:progress', { taskId, percent: 100 });
      }
      if (code === 0) task.progress = 100;
      toolsModule.log(code === 0 ? 'info' : 'error', taskId + ': ' + (error?.code || 'COMPLETED'));
      broadcastFloatballCount();
    });
  });
});

ipcMain.handle('download:pause', (event, taskId) => {
  const task = downloadTasks.get(taskId);
  if (task && task.proc) {
    task.proc.kill('SIGTERM');
    task.status = 'paused';
    return true;
  }
  return false;
});

ipcMain.handle('download:remove', (event, taskId) => {
  const task = downloadTasks.get(taskId);
  if (task && task.proc) {
    task.proc.kill('SIGKILL');
  }
  downloadTasks.delete(taskId);
  return true;
});

// ---------- IPC: 工具可用性检测 ----------
ipcMain.handle('tools:check', async () => {
  const results = {};
  for (const [name, p] of Object.entries(TOOLS)) {
    results[name] = fs.existsSync(p);
  }
  return results;
});

// ---------- IPC: Cookie 检测 ----------
// Cookie 实际读取由 yt-dlp --cookies-from-browser 处理，这里只检测浏览器是否安装
ipcMain.handle('cookies:detectBrowsers', async () => {
  return cookieModule.detectBrowsers();
});

// 仅检测浏览器配置文件存在，不验证 Cookie 能否读取或解密
ipcMain.handle('cookies:extract', async (event, { browser } = {}) => {
  const browserName = browser || config.cookieBrowser || 'chrome';
  const installed = cookieModule.detectBrowsers();
  if (!installed[browserName]) {
    return { success: false, error: `未检测到 ${browserName} 浏览器，请确认已安装并登录目标网站` };
  }
  return {
    success: true,
    count: 0,
    note: '仅检测到浏览器配置文件；启用 Cookie 后，解析和下载时才会尝试读取登录状态。',
  };
});

// ---------- IPC: 系统代理检测 ----------
ipcMain.handle('proxy:getSystem', async () => {
  // 读取 Windows 系统代理设置（通过注册表或环境变量）
  try {
    const { execSync } = require('child_process');
    // 通过 reg query 读取代理设置
    const output = execSync('reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings" /v ProxyServer', {
      encoding: 'utf-8',
      timeout: 5000,
    });
    const match = output.match(/ProxyServer\s+REG_SZ\s+(.+)/);
    if (match) {
      const proxyStr = match[1].trim();
      // 格式可能是 "127.0.0.1:7890" 或 "http=127.0.0.1:7890;https=..."
      if (proxyStr.includes('=')) {
        const parts = proxyStr.split(';');
        for (const part of parts) {
          const [proto, addr] = part.split('=');
          if (proto && addr) {
            const [server, port] = addr.split(':');
            return { server, port, type: proto.replace('https', 'https').replace('http', 'http') };
          }
        }
      } else {
        const [server, port] = proxyStr.split(':');
        return { server, port, type: 'http' };
      }
    }
  } catch (e) {
    // reg query 可能失败（沙箱限制或无代理）
  }
  // 降级：检查环境变量
  const httpProxy = process.env.HTTP_PROXY || process.env.http_proxy;
  if (httpProxy) {
    const match = httpProxy.match(/^(https?|socks5?):\/\/([^:]+):(\d+)/);
    if (match) {
      return { type: match[1], server: match[2], port: match[3] };
    }
  }
  return null;
});

// ================= 视频转换器 IPC =================

// 添加视频文件（文件选择对话框）
ipcMain.handle('converter:addFiles', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '选择视频文件',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: '视频文件', extensions: ['mp4', 'mkv', 'avi', 'mov', 'flv', 'wmv', 'webm', 'm4v', 'ts', 'mpg', 'mpeg', '3gp'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  });
  if (result.canceled) return [];
  return result.filePaths;
});

// 添加整个目录（扫描视频文件）
ipcMain.handle('converter:addFolder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '选择视频目录',
    properties: ['openDirectory'],
  });
  if (result.canceled || result.filePaths.length === 0) return [];
  return converterModule.scanVideoFiles(result.filePaths[0]);
});

// 选择字幕文件
ipcMain.handle('converter:chooseSubtitle', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '选择字幕文件',
    properties: ['openFile'],
    filters: [
      { name: '字幕文件', extensions: ['srt', 'ass', 'ssa', 'vtt', 'sub'] },
    ],
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

// 探测媒体信息
ipcMain.handle('converter:probe', async (event, filePath) => {
  if (!fs.existsSync(TOOLS.ffprobe)) {
    return { success: false, error: 'ffprobe 未安装，请将 ffmpeg 放到 resources/ffmpeg/' };
  }
  return converterModule.probeFile(TOOLS.ffprobe, filePath);
});

// 开始转换
ipcMain.handle('converter:start', async (event, job) => {
  if (!fs.existsSync(TOOLS.ffmpeg)) {
    return { success: false, error: 'ffmpeg 未安装，请将 ffmpeg 放到 resources/ffmpeg/' };
  }
  // 硬件加速跟随配置
  const jobWithHw = { ...job, hwaccel: job.hwaccel || 'none' };

  const result = await converterModule.convertFile(
    TOOLS.ffmpeg,
    TOOLS.ffprobe,
    jobWithHw,
    (progress) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('converter:progress', {
          ...progress,
          jobId: job.jobId,
        });
      }
    }
  );
  return result;
});

// 取消转换
ipcMain.handle('converter:cancel', (event, taskId) => {
  return converterModule.cancelTask(taskId);
});

ipcMain.handle('converter:cancelAll', () => {
  converterModule.cancelAll();
  return true;
});

// 打开输出目录
ipcMain.handle('converter:openOutput', async (event, dir) => {
  if (dir && fs.existsSync(dir)) {
    shell.openPath(dir);
    return true;
  }
  return false;
});

// ================= 内嵌浏览器 IPC =================

// 获取已嗅探到的媒体列表
ipcMain.handle('browser:getMedia', () => {
  return browserModule.getDetectedMedia();
});

// 清空嗅探列表
ipcMain.handle('browser:clearMedia', () => {
  browserModule.clearDetectedMedia();
  return true;
});

// ================= 辅助工具 IPC =================

// --- 批量重命名 ---
ipcMain.handle('rename:chooseDir', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '选择要操作的目录',
    properties: ['openDirectory'],
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

ipcMain.handle('rename:preview', (event, dir, op) => {
  toolsModule.log('info', `预览重命名: ${dir} (${op.type})`);
  return toolsModule.previewRename(dir, op);
});

ipcMain.handle('rename:apply', (event, dir, op) => {
  toolsModule.log('info', `执行重命名: ${dir} (${op.type})`);
  const result = toolsModule.applyRename(dir, op);
  toolsModule.log(result.success ? 'info' : 'error', `重命名完成: ${result.renamed} 个文件`);
  return result;
});

// --- 系统清理 ---
ipcMain.handle('clean:scan', () => {
  return toolsModule.scanClean(config.cacheDir);
});

ipcMain.handle('clean:run', (event, categories) => {
  toolsModule.log('info', `执行清理: ${categories.join(', ')}`);
  const result = toolsModule.runClean(categories, config.cacheDir);
  toolsModule.log('info', `清理完成，释放 ${toolsModule.formatBytes(result.freed)}`);
  return result;
});

// --- 诊断 ---
ipcMain.handle('diagnose:run', () => {
  const toolPaths = {};
  for (const [name, p] of Object.entries(TOOLS)) {
    toolPaths[name] = fs.existsSync(p);
  }
  return toolsModule.runDiagnose({ tools: toolPaths, config });
});

// 导出日志到桌面
ipcMain.handle('diagnose:exportLog', async () => {
  const desktop = app.getPath('desktop');
  const logPath = path.join(desktop, `XGetClone_log_${Date.now()}.txt`);
  try {
    const lines = toolsModule.getLogs().map((l) => `[${l.time}] [${l.level}] ${l.message}`);
    const content = 'XGet Clone 运行日志\n' + '='.repeat(40) + '\n' + lines.join('\n');
    fs.writeFileSync(logPath, content, 'utf-8');
    shell.showItemInFolder(logPath);
    return { success: true, path: logPath };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// --- 运行日志 ---
ipcMain.handle('log:get', () => toolsModule.getLogs());
ipcMain.handle('log:clear', () => { toolsModule.clearLogs(); return true; });

// --- 悬浮球 ---
let floatBallWindow = null;

function createFloatBall() {
  if (floatBallWindow && !floatBallWindow.isDestroyed()) return floatBallWindow;
  floatBallWindow = new BrowserWindow({
    width: 180,
    height: 220,
    frame: false,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    transparent: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  floatBallWindow.loadFile(path.join(__dirname, 'src', 'renderer', 'floatball.html'));
  floatBallWindow.on('closed', () => { floatBallWindow = null; });
  return floatBallWindow;
}

ipcMain.handle('floatball:toggle', () => {
  if (floatBallWindow && !floatBallWindow.isDestroyed()) {
    floatBallWindow.close();
    return false;
  }
  createFloatBall();
  return true;
});

ipcMain.handle('floatball:getState', () => {
  return !!(floatBallWindow && !floatBallWindow.isDestroyed());
});

// 悬浮球控制下载
ipcMain.handle('download:pauseAll', () => {
  let n = 0;
  for (const [id, task] of downloadTasks.entries()) {
    if (task.status === 'downloading' && task.proc) {
      task.proc.kill('SIGTERM');
      task.status = 'paused';
      n++;
      if (mainWindow) mainWindow.webContents.send('download:status', { taskId: id, status: 'paused' });
    }
  }
  broadcastFloatballCount();
  return n;
});

// 获取当前活动下载数
ipcMain.handle('download:getActiveCount', () => {
  let active = 0;
  let paused = 0;
  for (const task of downloadTasks.values()) {
    if (task.status === 'downloading' || task.status === 'merging') active++;
    else if (task.status === 'paused') paused++;
  }
  return { active, paused };
});

// 向悬浮球广播下载计数
function broadcastFloatballCount() {
  if (floatBallWindow && !floatBallWindow.isDestroyed()) {
    let active = 0;
    for (const task of downloadTasks.values()) {
      if (task.status === 'downloading' || task.status === 'merging') active++;
    }
    floatBallWindow.webContents.send('download:count', { active });
  }
}

ipcMain.handle('floatball:showMain', () => {
  showMainWindow();
  return true;
});

// ================= 授权 / 付费 IPC =================
ipcMain.handle('license:get', () => {
  return {
    ...licenseModule.getLicense(),
    machineId: licenseModule.getMachineId(),
    freeLimits: licenseModule.FREE_LIMITS,
    dailyCount: licenseModule.getDailyCount(),
    serverConfig: config.licenseServer, // 返回服务器配置供设置页展示
  };
});

ipcMain.handle('license:activate', async (event, code) => {
  toolsModule.log('info', `尝试激活: ${String(code).slice(0, 12)}...`);
  const result = await licenseModule.activate(code, config.licenseServer);
  toolsModule.log(result.success ? 'info' : 'error', result.success
    ? `激活成功: ${result.level}（${result.source === 'online' ? '在线' : '本地'}验证）`
    : `激活失败: ${result.error}`);
  return result;
});

// 在线校验当前授权（下载前调用，可远程吊销）
ipcMain.handle('license:refreshOnline', async () => {
  if (!config.licenseServer || !config.licenseServer.enabled || !config.licenseServer.url) {
    return { source: 'local', note: '未配置在线验证服务器' };
  }
  return licenseModule.refreshOnline(config.licenseServer);
});

// ---------- 应用生命周期 ----------
// 禁用 GPU 硬件加速（兼容沙箱/虚拟环境，避免 GPU 进程崩溃）
app.disableHardwareAcceleration();
const ownsAppInstance = !app.requestSingleInstanceLock || app.requestSingleInstanceLock();
if (!ownsAppInstance) app.quit();
app.on('before-quit', () => { isQuitting = true; });
app.on('second-instance', showMainWindow);
if (ownsAppInstance) app.whenReady().then(async () => {
  // app ready 后才能调用 getPath
  APP_DATA_DIR = path.join(app.getPath('userData'), 'XGetClone');
  CONFIG_FILE = path.join(APP_DATA_DIR, 'config.json');
  if (!DEFAULT_CONFIG.downloadDir) {
    DEFAULT_CONFIG.downloadDir = path.join(app.getPath('downloads'), 'XGetClone');
  }
  if (!DEFAULT_CONFIG.cacheDir) {
    DEFAULT_CONFIG.cacheDir = path.join(APP_DATA_DIR, 'cache');
  }
  // 合并默认值，但空值不覆盖正确路径
  config = { ...DEFAULT_CONFIG, ...config };
  if (!config.downloadDir) config.downloadDir = DEFAULT_CONFIG.downloadDir;
  if (!config.cacheDir) config.cacheDir = DEFAULT_CONFIG.cacheDir;

  ensureDataDir();
  loadConfig();
  ensureDataDir(); // loadConfig 后再次确保目录存在
  operationLog = createOperationLog(APP_DATA_DIR);
  browserBridge = new BrowserBridge({ directory: path.join(APP_DATA_DIR, 'browser-bridge'), nodePath: TOOLS.node, sourceRoot: path.join(__dirname, 'src'), onRevoke: revokeBrowserJobs });
  try { await browserBridge.start(); } catch { toolsModule.log('warn', 'BROWSER_BRIDGE_START_FAILED'); }

  // 初始化授权与下载计数
  licenseModule.initLicense(path.join(APP_DATA_DIR, 'license.dat'));
  licenseModule.initDailyCounter(path.join(APP_DATA_DIR, 'daily.dat'));

  // Use the existing program icon for the notification area.
  try { trayIcon = await app.getFileIcon(process.execPath, { size: 'small' }); }
  catch { /* Tray mode falls back to minimizing in the taskbar if no icon is available. */ }
  createWindow();

  // 初始化浏览器媒体嗅探（监听 webview 的网络响应）
  browserModule.initMediaSniffer(() => mainWindow);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    } else showMainWindow();
  });
});

app.on('window-all-closed', () => {
  browserBridge?.close();
  for (const controller of browserParses) controller.abort();
  // 终止所有下载进程
  for (const task of downloadTasks.values()) {
    if (task.proc) task.proc.kill('SIGKILL');
  }
  // 终止所有转换进程
  converterModule.cancelAll();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
// Normal quit also removes this process's invocation folders if close callbacks have not run yet.
app.on('will-quit', () => {
  destroyTray();
  browserBridge?.close();
  for (const controller of browserParses) controller.abort();
  for (const task of downloadTasks.values()) if (task.proc) task.proc.kill('SIGKILL');
  converterModule.cancelAll();
  ytdlp.cleanupAllContexts();
});
