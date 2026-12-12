/**
 * XGet Clone - Electron 主进程
 * 职责：窗口创建、IPC 通信、子进程管理（yt-dlp/ffmpeg）、配置持久化
 */
const { app, BrowserWindow, ipcMain, clipboard, dialog, shell, safeStorage, session } = require('electron');
const path = require('path');
const fs = require('fs');
const policy = require('./src/main/ipc-policy');
const { secureWindow, secureSessions } = require('./src/main/window-security');
const processControl = require('./src/main/process-control');
const grants = {
  inputs: new policy.Grants(), dirs: new policy.Grants(),
  subtitles: new policy.Grants(), rename: new policy.Grants(),
};

// ---------- Cookie 模块 ----------
const cookieModule = require('./src/main/cookies');
const { TaskStore } = require('./src/main/task-store');
const { Scheduler } = require('./src/main/scheduler');
const ytdlp = require('./src/main/ytdlp');
const download = require('./src/main/download');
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
  downloadDir: '',   // app ready 后填充
  cacheDir: '',      // app ready 后填充
  maxConcurrent: 3,
  speedLimit: 'unlimited',
  useCookies: false,   // 默认关闭（Chrome运行时Cookie库被锁会导致解析/下载失败，需要时再开启）
  cookieBrowser: 'chrome',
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
let floatBallWindow = null;
let config = { ...DEFAULT_CONFIG };

// ---------- 配置管理 ----------
function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const raw = fs.readFileSync(CONFIG_FILE, 'utf-8');
      const saved = JSON.parse(raw);
      // 合并但不让空值覆盖默认路径
      config = { ...DEFAULT_CONFIG, ...saved };
      if (!config.downloadDir) config.downloadDir = DEFAULT_CONFIG.downloadDir;
      config.cacheDir = DEFAULT_CONFIG.cacheDir;
      config.proxy = { ...DEFAULT_CONFIG.proxy, ...saved.proxy };
      config.licenseServer = { ...DEFAULT_CONFIG.licenseServer, ...saved.licenseServer };
    }
  } catch (e) {
    console.error('Config load failed:', e);
  }
}

function saveConfig(next) {
  const temporary = path.join(APP_DATA_DIR, 'config-' + require('node:crypto').randomUUID() + '.tmp');
  fs.writeFileSync(temporary, JSON.stringify(next, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  fs.renameSync(temporary, CONFIG_FILE);
}

// Every privileged IPC route goes through the same sender check, including
// dynamically registered queue controls. A guest or subframe never qualifies.
function handle(channel, callback) {
  ipcMain.handle(channel, (event, ...args) => {
    policy.authorize(event, channel, mainWindow, floatBallWindow);
    policy.validateSimple(channel, args[0]);
    return callback(event, ...args);
  });
}

function runtimeConfig() {
  return { ...config, proxy: { ...config.proxy }, tempRoot: path.join(APP_DATA_DIR, 'temp') };
}

function outsideCleanup(dir) {
  return policy.outputAllowed(APP_DATA_DIR, dir);
}

// ---------- 窗口创建 ----------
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
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true, // 启用 <webview> 内嵌浏览器
    },
  });

  secureWindow(mainWindow, true);
  mainWindow.loadFile(path.join(__dirname, 'src', 'renderer', 'index.html'));

  if (isDev && process.argv.includes('--dev')) {
    mainWindow.webContents.openDevTools();
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// ---------- IPC: 配置 ----------
handle('config:get', () => policy.publicConfig(config));

handle('config:set', async (event, patch) => {
  const next = policy.mergeConfig(config, patch, grants.dirs);
  if (next.licenseServer.url && next.licenseServer.url !== config.licenseServer.url) {
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'warning', buttons: ['取消', '保存'], defaultId: 0, cancelId: 0,
      message: '更改在线验证服务器？启用后会向该地址发送机器码和激活码。',
      detail: next.licenseServer.url,
    });
    if (response !== 1) throw new Error('已取消更改验证服务器');
  }
  saveConfig(next);
  config = next;
  scheduler.setLimit(config.maxConcurrent);
  return policy.publicConfig(config);
});

handle('config:chooseDir', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'createDirectory'],
  });
  if (!result.canceled && result.filePaths.length > 0) {
    const dir = result.filePaths[0];
    if (!outsideCleanup(dir)) {
      dialog.showErrorBox('无法选择目录', '请勿将成品保存在应用缓存或临时目录。');
      return null;
    }
    return grants.dirs.add(dir);
  }
  return null;
});

// ---------- IPC: 剪贴板 ----------
handle('clipboard:read', () => {
  return clipboard.readText();
});

handle('clipboard:hasUrl', () => {
  const text = clipboard.readText().trim();
  return /^https?:\/\/.+/i.test(text);
});

// ---------- IPC: 打开目录 ----------
function openDirectory(dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return false;
  const target = path.resolve(dir);
  const approved = [config.downloadDir,
    ...scheduler.list('download').map(t => t.options.downloadDir),
    ...scheduler.list('converter').map(t => t.options.outputDir || path.dirname(t.options.input))];
  if (!approved.some(p => path.resolve(p) === target) && !grants.dirs.has(target)) return false;
  if (!fs.lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) return false;
  return shell.openPath(target).then(error => !error);
}

handle('shell:openPath', (event, dir) => openDirectory(dir));
handle('shell:showItemInFolder', (event, file) => {
  if (typeof file !== 'string' || ![...scheduler.tasks.values()].some(t => t.output === file)) return false;
  shell.showItemInFolder(file);
  return true;
});

// ---------- IPC: yt-dlp 解析 ----------
// Cookie failures remain visible; never silently retry as an anonymous user.
handle('ytdlp:parse', async (event, url) => {
  const result = await ytdlp.parse(url, runtimeConfig(), TOOLS);
  if (!result.success) toolsModule.log('warn', '解析失败: ' + result.code);
  return result;
});

// ---------- IPC: 下载管理 ----------
function sendToMain(channel, data) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, data);
}

const scheduler = new Scheduler({
  limit: config.maxConcurrent,
  run(task, controls) {
    const dir = task.kind === 'download' ? task.options.downloadDir
      : task.options.outputDir || path.dirname(task.options.input);
    if (!outsideCleanup(dir)) {
      return { success: false, code: 'OUTPUT_DIR', error: '原输出目录不可用或位于应用缓存中，请恢复原目录后重试或重新选择目录创建任务。' };
    }
    if (task.kind === 'download') {
      return download.runDownload(task, controls, runtimeConfig(), TOOLS).then(result => {
        if (!controls.signal.aborted) toolsModule.log(result.success ? 'info' : 'error', task.taskId + ': ' + (result.code || 'COMPLETED'));
        return result;
      });
    }
    return converterModule.convertFile(TOOLS.ffmpeg, TOOLS.ffprobe, task.options,
      ({ percent }) => controls.report(percent), controls.signal);
  },
  notify(task) {
    sendToMain(task.kind + ':status', task);
    if (task.kind === 'download') broadcastFloatballCount();
  },
  progress({ kind, taskId, progress }) {
    sendToMain(kind + ':progress', { taskId, percent: progress });
  },
});

for (const kind of ['download', 'converter']) {
  handle(kind + ':list', () => scheduler.list(kind));
  for (const action of ['pause', 'resume', 'retry', 'remove']) {
    handle(kind + ':' + action, (event, id) => {
      const ok = scheduler.control(kind, action, id);
      if (kind === 'download') broadcastFloatballCount();
      return ok;
    });
  }
}

handle('download:start', async (event, opts) => {
  policy.validateDownload(opts);
  if (!outsideCleanup(config.downloadDir)) return ytdlp.failure('OUTPUT_FAILED');
  const invalid = download.checkDownload(opts, config, TOOLS);
  if (invalid) return invalid;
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

  // Charge once per logical task. Pauses and retries keep the original id.
  const task = scheduler.add('download', { ...opts, downloadDir: config.downloadDir });
  if (licenseModule.getLevel() === licenseModule.LEVELS.FREE) licenseModule.incrementDailyCount();
  return { success: true, taskId: task.taskId, task };
});

// ---------- IPC: 工具可用性检测 ----------
handle('tools:check', async () => {
  const results = {};
  for (const [name, p] of Object.entries(TOOLS)) {
    results[name] = fs.existsSync(p);
  }
  return results;
});

// ---------- IPC: Cookie 检测 ----------
// Cookie 实际读取由 yt-dlp --cookies-from-browser 处理，这里只检测浏览器是否安装
handle('cookies:detectBrowsers', async () => {
  return cookieModule.detectBrowsers();
});

// 仅检测浏览器配置文件存在，不验证 Cookie 能否读取或解密
handle('cookies:extract', async (event, { browser } = {}) => {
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
handle('proxy:getSystem', async () => {
  // 读取 Windows 系统代理设置（通过注册表或环境变量）
  try {
    const { execFileSync } = require('node:child_process');
    if (process.platform !== 'win32' || !path.isAbsolute(process.env.SystemRoot)) throw new Error('Windows registry unavailable');
    const reg = path.join(process.env.SystemRoot, 'System32', 'reg.exe');
    const output = execFileSync(reg, [
      'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyServer',
    ], {
      windowsHide: true,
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
handle('converter:addFiles', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '选择视频文件',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: '视频文件', extensions: ['mp4', 'mkv', 'avi', 'mov', 'flv', 'wmv', 'webm', 'm4v', 'ts', 'mpg', 'mpeg', '3gp'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  });
  if (result.canceled) return [];
  return result.filePaths.map(file => grants.inputs.add(file));
});

// 添加整个目录（扫描视频文件）
handle('converter:addFolder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '选择视频目录',
    properties: ['openDirectory'],
  });
  if (result.canceled || result.filePaths.length === 0) return [];
  const files = converterModule.scanVideoFiles(result.filePaths[0]);
  for (const file of files) grants.inputs.add(file.path);
  return files;
});

// 选择字幕文件
handle('converter:chooseSubtitle', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '选择字幕文件',
    properties: ['openFile'],
    filters: [
      { name: '字幕文件', extensions: ['srt', 'ass', 'ssa', 'vtt', 'sub'] },
    ],
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return grants.subtitles.add(result.filePaths[0]);
});

// 探测媒体信息
const previewController = new AbortController();
let previewQueue = Promise.resolve();
handle('converter:probe', async (event, filePath) => {
  policy.assertAllowed(grants.inputs.has(filePath));
  if (!fs.existsSync(TOOLS.ffprobe)) {
    return { success: false, error: 'ffprobe 未安装，请将 ffmpeg 放到 resources/ffmpeg/' };
  }
  previewQueue = previewQueue.then(() => converterModule.probeFile(TOOLS.ffprobe, filePath, { signal: previewController.signal }));
  return previewQueue;
});

// 开始转换
handle('converter:start', async (event, job) => {
  policy.validateConversion(job, grants);
  policy.assertAllowed(outsideCleanup(job.outputDir || path.dirname(job.input)));
  if (!fs.existsSync(TOOLS.ffprobe)) return { success: false, error: '缺少 FFprobe，无法校验成品' };
  if (!fs.existsSync(TOOLS.ffmpeg)) {
    return { success: false, error: 'ffmpeg 未安装，请将 ffmpeg 放到 resources/ffmpeg/' };
  }
  const task = scheduler.add('converter', job);
  return { success: true, taskId: task.taskId, task };
});

handle('converter:cancel', (event, taskId) => scheduler.control('converter', 'pause', taskId));
handle('converter:cancelAll', () => scheduler.pauseAll('converter'));

// 打开输出目录
handle('converter:openOutput', (event, dir) => openDirectory(dir));

// ================= 内嵌浏览器 IPC =================

// 获取已嗅探到的媒体列表
handle('browser:getMedia', () => {
  return browserModule.getDetectedMedia();
});

// 清空嗅探列表
handle('browser:clearMedia', () => {
  browserModule.clearDetectedMedia();
  return true;
});

// ================= 辅助工具 IPC =================

// --- 批量重命名 ---
handle('rename:chooseDir', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '选择要操作的目录',
    properties: ['openDirectory'],
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return grants.rename.add(result.filePaths[0]);
});

handle('rename:preview', (event, dir, op) => {
  policy.assertAllowed(grants.rename.has(dir));
  policy.validateRename(op, false);
  return toolsModule.previewRename(dir, op);
});

handle('rename:apply', (event, dir, op) => {
  policy.assertAllowed(grants.rename.has(dir));
  policy.validateRename(op, true);
  const result = toolsModule.applyRename(dir, op);
  toolsModule.log(result.success ? 'info' : 'error', `重命名完成: ${result.renamed} 个文件`);
  return result;
});

// --- 系统清理 ---
handle('clean:scan', () => {
  return toolsModule.scanClean(config.cacheDir);
});

handle('clean:run', async (event, categories) => {
  if (categories.includes('cache') && !outsideCleanup(config.downloadDir)) {
    return { success: false, error: '请先确认下载目录可用，且位于应用缓存之外。' };
  }
  const labels = { temp: '本应用遗留临时文件', cache: '本应用缓存', recycle: '系统回收站中的全部文件' };
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'warning', buttons: ['取消', '确认清理'], defaultId: 0, cancelId: 0,
    message: '以下内容将永久删除', detail: categories.map(key => labels[key]).join('、'),
  });
  if (response !== 1) return { success: false, error: '已取消清理' };
  toolsModule.log('info', `执行清理: ${categories.join(', ')}`);
  const result = toolsModule.runClean(categories, config.cacheDir);
  toolsModule.log('info', `清理完成，释放 ${toolsModule.formatBytes(result.freed)}`);
  return result;
});

// --- 诊断 ---
handle('diagnose:run', () => toolsModule.runDiagnose({ tools: TOOLS, config }));

// 导出日志到桌面
handle('diagnose:exportLog', async () => {
  const desktop = app.getPath('desktop');
  const logPath = path.join(desktop, `XGetClone_log_${Date.now()}.txt`);
  try {
    const lines = toolsModule.getLogs().map((l) => `[${l.time}] [${l.level}] ${l.message}`);
    const content = 'XGet Clone 运行日志\n' + '='.repeat(40) + '\n' + lines.join('\n');
    fs.writeFileSync(logPath, content, { encoding: 'utf8', flag: 'wx' });
    shell.showItemInFolder(logPath);
    return { success: true, path: logPath };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// --- 运行日志 ---
handle('log:get', () => toolsModule.getLogs());
handle('log:clear', () => { toolsModule.clearLogs(); return true; });

// --- 悬浮球 ---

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
      preload: path.join(__dirname, 'src', 'main', 'float-preload.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  secureWindow(floatBallWindow, false);
  floatBallWindow.loadFile(path.join(__dirname, 'src', 'renderer', 'floatball.html'));
  floatBallWindow.on('closed', () => { floatBallWindow = null; });
  return floatBallWindow;
}

handle('floatball:toggle', () => {
  if (floatBallWindow && !floatBallWindow.isDestroyed()) {
    floatBallWindow.close();
    return false;
  }
  createFloatBall();
  return true;
});

handle('floatball:getState', () => {
  return !!(floatBallWindow && !floatBallWindow.isDestroyed());
});

// 悬浮球控制下载
handle('download:pauseAll', () => scheduler.pauseAll('download'));
handle('download:getActiveCount', () => scheduler.counts());

function broadcastFloatballCount() {
  if (floatBallWindow && !floatBallWindow.isDestroyed()) {
    floatBallWindow.webContents.send('download:count', scheduler.counts());
  }
}

function showMain() {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  return true;
}

handle('floatball:showMain', showMain);

// ================= 授权 / 付费 IPC =================
handle('license:get', () => {
  return {
    level: licenseModule.getLevel(),
    expireAt: licenseModule.getLicense().expireAt,
    machineId: licenseModule.getMachineId(),
    freeLimits: licenseModule.FREE_LIMITS,
    dailyCount: licenseModule.getDailyCount(),
  };
});

handle('license:activate', async (event, code) => {
  const result = await licenseModule.activate(code, config.licenseServer);
  toolsModule.log(result.success ? 'info' : 'error', result.success
    ? `激活成功: ${result.level}（${result.source === 'online' ? '在线' : '本地'}验证）`
    : '激活失败');
  return result;
});

// 在线校验当前授权（下载前调用，可远程吊销）
handle('license:refreshOnline', async () => {
  if (!config.licenseServer || !config.licenseServer.enabled || !config.licenseServer.url) {
    return { source: 'local', note: '未配置在线验证服务器' };
  }
  return licenseModule.refreshOnline(config.licenseServer);
});

function storageWarning() {
  toolsModule.log('error', 'TASK_STORAGE_UNAVAILABLE');
  dialog.showErrorBox('任务记录不可用', '无法安全读写任务数据库。本次将仅使用内存，新增任务和变更无法在重启后恢复。请检查用户目录的磁盘空间、权限及系统加密服务后重启。');
}

function restoreTasks() {
  let store;
  try {
    // URLs can contain access tokens. Never silently downgrade to plain text.
    if (!safeStorage.isEncryptionAvailable() ||
        (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) {
      throw new Error('Secure storage unavailable');
    }
    store = new TaskStore(path.join(APP_DATA_DIR, 'tasks.sqlite'), safeStorage);
    scheduler.attachStore(store, storageWarning);
    if (store.skipped) {
      dialog.showErrorBox('部分任务未恢复', `有 ${store.skipped} 条记录无法读取，已保留原记录。`);
    }
  } catch {
    try { store?.close(); } catch { /* leave original database intact */ }
    storageWarning();
  }
}

// ---------- 应用生命周期 ----------
// 禁用 GPU 硬件加速（兼容沙箱/虚拟环境，避免 GPU 进程崩溃）
app.enableSandbox();
app.disableHardwareAcceleration();
if (!app.requestSingleInstanceLock()) app.quit();
else app.whenReady().then(() => {
  app.on('second-instance', showMain);
  // app ready 后才能调用 getPath
  APP_DATA_DIR = path.join(app.getPath('userData'), 'XGetClone');
  CONFIG_FILE = path.join(APP_DATA_DIR, 'config.json');
  if (!DEFAULT_CONFIG.downloadDir) {
    DEFAULT_CONFIG.downloadDir = path.join(app.getPath('downloads'), 'XGetClone');
  }
  if (!DEFAULT_CONFIG.cacheDir) {
    DEFAULT_CONFIG.cacheDir = path.join(APP_DATA_DIR, 'cache');
  }
  config = { ...DEFAULT_CONFIG };
  loadConfig();
  // A disconnected output volume must never block the task list or settings.
  for (const dir of [APP_DATA_DIR, config.cacheDir, path.join(APP_DATA_DIR, 'temp'), config.downloadDir]) {
    try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); }
    catch { toolsModule.log('warn', 'DIRECTORY_UNAVAILABLE'); }
  }
  if (!outsideCleanup(config.downloadDir)) {
    dialog.showErrorBox('下载目录不可用', '请连接原磁盘或在设置中重新选择下载目录。现有任务保留原路径。');
  }
  scheduler.setLimit(config.maxConcurrent);
  restoreTasks();

  // 初始化授权与下载计数
  licenseModule.initLicense(path.join(APP_DATA_DIR, 'license.dat'));
  licenseModule.initDailyCounter(path.join(APP_DATA_DIR, 'daily.dat'));

  secureSessions(session);
  browserModule.initMediaSniffer(() => mainWindow);
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('before-quit', () => {
  scheduler.pauseAll('download');
  scheduler.pauseAll('converter');
});
app.on('will-quit', () => {
  previewController.abort();
  processControl.stopAll();
  converterModule.cancelAll();
  scheduler.closeStore();
});

app.on('window-all-closed', () => {
  scheduler.pauseAll('download');
  scheduler.pauseAll('converter');
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
