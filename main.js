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
const { BrowserBridge } = require('./src/main/browser-bridge');
const { attachEditMenu } = require('./src/main/edit-menu');
const { createOperationLog } = require('./src/main/operation-log');
const { DownloadQueue } = require('./src/main/download-queue');
const { createDownloadRunner, prepareRequest } = require('./src/main/download-job');
const { createOutputStage } = require('./src/main/safe-output');
const { previewPlaylist } = require('./src/main/playlist-preview');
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
const activeBrowserDownloads = new Set();
function revokeBrowserJobs() {
  for (const controller of browserParses) controller.abort();
  if (downloadQueue.revoke((request, task) => request.browserAuth || activeBrowserDownloads.has(task.taskId), ytdlp.failure('BROWSER_AUTH_REVOKED'))) {
    operationLog('download', 'BROWSER_AUTH_REVOKED');
  }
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
  downloadQueue.pump();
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
      operationLog('parse', result.code, result.reason);
    }
    return result;
  } finally { if (controller) browserParses.delete(controller); }
});

// ---------- IPC: 下载管理 ----------
const runDownload = createDownloadRunner({
  ytdlp, tools: TOOLS, spawn, createOutputStage,
  probe: (file, signal) => converterModule.probeFile(TOOLS.ffprobe, file, { signal }),
  license: licenseModule,
  getConfig: () => ({ ...config, proxy: { ...config.proxy } }),
  getCookies: browserCookieProvider,
  onStart: taskId => {
    toolsModule.log('info', '开始下载: ' + taskId);
    operationLog('download', 'STARTED');
  },
  onResult: (taskId, result, reason, exitCode) => {
    const code = result.success ? 'COMPLETED' : result.code;
    operationLog('download', code, reason, exitCode);
    toolsModule.log(result.success ? 'info' : 'warn', taskId + ': ' + code);
    if (code === 'SESSION_REAUTH_REQUIRED') browserBridge?.invalidate();
  },
  onCleanupError: () => toolsModule.log('warn', 'TEMP_CLEANUP_FAILED'),
});

const downloadQueue = new DownloadQueue({
  getLimit: () => config.maxConcurrent,
  run: async (request, control) => {
    if (ytdlp.usesExtension(config)) activeBrowserDownloads.add(control.taskId);
    try { return await runDownload(request, control); }
    finally { activeBrowserDownloads.delete(control.taskId); }
  },
  onChange(task, kind) {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('download:change', { task, kind });
      if (kind === 'upsert') {
        const { taskId, status, code, error, action } = task;
        mainWindow.webContents.send('download:status', { taskId, status, code, error, action });
      }
    }
    broadcastFloatballCount();
  },
  onError: (error, operation) => toolsModule.log('warn', 'DOWNLOAD_QUEUE_' + operation.toUpperCase() + '_FAILED'),
});

ipcMain.handle('download:start', (event, opts) => {
  if (!trustedMainFrame(event)) return ytdlp.failure('BROWSER_AUTH_INVALID');
  const prepared = prepareRequest(opts, config, TOOLS, ytdlp, fs.existsSync);
  if (!prepared.success) return prepared;
  if (typeof prepared.request.downloadDir !== 'string' || !path.isAbsolute(prepared.request.downloadDir)) return ytdlp.failure('OUTPUT_WRITE_FAILED');
  try {
    const task = downloadQueue.enqueue(prepared.request);
    if (task) return { success: true, taskId: task.taskId, task };
  } catch { /* The task remains unqueued when its history cannot be written. */ }
  return { success: false, code: 'QUEUE_UNAVAILABLE', error: '无法保存下载任务', action: '请检查软件数据目录的权限和磁盘空间。' };
});

ipcMain.handle('download:list', event => trustedMainFrame(event) ? downloadQueue.list() : []);
ipcMain.handle('download:pause', (event, taskId) => trustedMainFrame(event) && downloadQueue.pause(taskId));
ipcMain.handle('download:retry', (event, taskId) => trustedMainFrame(event) && downloadQueue.retry(taskId));
ipcMain.handle('download:remove', (event, taskId) => trustedMainFrame(event) && downloadQueue.remove(taskId));
ipcMain.handle('download:locate', (event, taskId, index) => {
  if (!trustedMainFrame(event) || !Number.isSafeInteger(index) || index < 0) return { success: false, error: '无法定位文件' };
  const file = downloadQueue.get(taskId)?.artifacts?.[index]?.path;
  try {
    if (file && path.isAbsolute(file) && fs.lstatSync(file).isFile()) {
      shell.showItemInFolder(file);
      return { success: true };
    }
  } catch { /* File may have moved or the drive may be disconnected. */ }
  return { success: false, error: '原保存位置的文件已移动、删除，或所在的磁盘已断开。' };
});

ipcMain.handle('download:previewPlaylist', async (event, url, offset) => {
  if (!trustedMainFrame(event)) return ytdlp.failure('BROWSER_AUTH_INVALID');
  const controller = new AbortController();
  browserParses.add(controller);
  try {
    const result = await previewPlaylist(url, { ...config, proxy: { ...config.proxy } }, TOOLS, {
      signal: controller.signal, cookieProvider: browserCookieProvider, offset,
    });
    if (result.code === 'SESSION_REAUTH_REQUIRED') browserBridge?.invalidate();
    return result;
  } finally { browserParses.delete(controller); }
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
  if (!trustedMainFrame(event) || typeof job?.input !== 'string') {
    return { success: false, error: '请选择要转换的本地文件。' };
  }
  if (!fs.existsSync(TOOLS.ffmpeg)) {
    return { success: false, error: 'ffmpeg 未安装，请将 ffmpeg 放到 resources/ffmpeg/' };
  }
  // 硬件加速跟随配置
  const jobWithHw = { ...job, signal: undefined, hwaccel: job.hwaccel || 'none' };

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

ipcMain.handle('rename:apply', (event, dir, op, approvedFiles) => {
  if (!trustedMainFrame(event) || !Array.isArray(approvedFiles)) return { success: false, error: '请重新预览改名清单。' };
  toolsModule.log('info', `执行重命名: ${dir} (${op.type})`);
  const result = toolsModule.applyRename(dir, op, approvedFiles);
  toolsModule.log(result.success ? 'info' : 'error', `重命名完成: ${result.renamed || 0} 个文件`);
  return result;
});

// --- 系统清理 ---
ipcMain.handle('clean:scan', event => {
  if (!trustedMainFrame(event)) return { success: false, error: '无法扫描软件缓存。' };
  return toolsModule.scanClean(DEFAULT_CONFIG.cacheDir);
});

ipcMain.handle('clean:run', (event, categories) => {
  if (!trustedMainFrame(event) || !Array.isArray(categories) || !categories.every(id => id === 'cache')) {
    return { success: false, error: '请选择软件缓存。' };
  }
  const result = toolsModule.runClean(categories, DEFAULT_CONFIG.cacheDir);
  toolsModule.log('info', `清理完成，释放 ${toolsModule.formatBytes(result.freed)}`);
  return result;
});

// --- 诊断 ---
ipcMain.handle('diagnose:run', () => toolsModule.runDiagnose({ tools: TOOLS, config }));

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
  return downloadQueue.pauseAll();
});

// 获取当前活动下载数
ipcMain.handle('download:getActiveCount', () => downloadQueue.counts());

// 向悬浮球广播下载计数
function broadcastFloatballCount() {
  if (floatBallWindow && !floatBallWindow.isDestroyed()) {
    floatBallWindow.webContents.send('download:count', downloadQueue.counts());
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
let quitReady = false;
app.on('before-quit', event => {
  if (quitReady) return;
  event.preventDefault();
  if (isQuitting) return;
  isQuitting = true;
  const drained = downloadQueue.shutdown();
  for (const controller of browserParses) controller.abort();
  browserBridge?.close();
  converterModule.cancelAll();
  let timer;
  const deadline = new Promise(resolve => { timer = setTimeout(resolve, 3500); });
  Promise.race([drained, deadline]).finally(() => {
    clearTimeout(timer);
    quitReady = true;
    app.quit();
  });
});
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
  downloadQueue.load(path.join(APP_DATA_DIR, 'downloads.json'));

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
  if (process.platform !== 'darwin' && !isQuitting) app.quit();
});
// Normal quit also removes this process's invocation folders if close callbacks have not run yet.
app.on('will-quit', () => {
  destroyTray();
  browserBridge?.close();
  for (const controller of browserParses) controller.abort();
  downloadQueue.shutdown();
  converterModule.cancelAll();
  ytdlp.cleanupAllContexts();
});
