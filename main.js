/**
 * XGet Clone - Electron 主进程
 * 职责：窗口创建、IPC 通信、子进程管理（yt-dlp/ffmpeg）、配置持久化
 */
const { app, BrowserWindow, ipcMain, clipboard, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn, execFile } = require('child_process');

// ---------- Cookie 模块 ----------
const cookieModule = require('./src/main/cookies');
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
let config = { ...DEFAULT_CONFIG };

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

  mainWindow.loadFile(path.join(__dirname, 'src', 'renderer', 'index.html'));

  if (isDev) {
    mainWindow.webContents.openDevTools();
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// ---------- IPC: 配置 ----------
ipcMain.handle('config:get', () => config);

ipcMain.handle('config:set', (event, patch) => {
  config = { ...config, ...patch };
  // 嵌套对象合并（如 proxy）
  if (patch.proxy) {
    config.proxy = { ...DEFAULT_CONFIG.proxy, ...config.proxy, ...patch.proxy };
  }
  if (patch.licenseServer) {
    config.licenseServer = { ...DEFAULT_CONFIG.licenseServer, ...config.licenseServer, ...patch.licenseServer };
  }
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
// 构建解析参数（withCookies 控制是否附加浏览器 Cookie）
function buildParseArgs(url, withCookies) {
  const args = ['--dump-json', '--no-warnings', '--no-playlist'];
  // 代理
  if (config.proxy.enabled) {
    const proxyUrl = config.proxy.port
      ? `${config.proxy.type}://${config.proxy.server}:${config.proxy.port}`
      : `${config.proxy.type}://${config.proxy.server}`;
    args.push('--proxy', proxyUrl);
  }
  // Cookie
  if (withCookies && config.useCookies && !config.privacyMode && config.cookieBrowser) {
    args.push('--cookies-from-browser', config.cookieBrowser);
  }
  // 优先 MP4
  if (config.preferMp4) {
    args.push('--format-sort', 'ext:mp4:m4a');
  }
  args.push(url);
  return args;
}

function execYtdlp(args) {
  return new Promise((resolve) => {
    execFile(TOOLS.ytDlp, args, {
      maxBuffer: 10 * 1024 * 1024,
      timeout: 60000,
    }, (err, stdout, stderr) => {
      resolve({ err, stdout, stderr });
    });
  });
}

// 解析 URL，返回视频信息（标题、缩略图、时长、可用格式）
// 健壮性：Cookie 读取失败（如 Chrome 正在运行锁库）时自动去 Cookie 重试
ipcMain.handle('ytdlp:parse', async (event, url) => {
  const wantCookies = config.useCookies && !config.privacyMode && config.cookieBrowser;

  let { err, stdout, stderr } = await execYtdlp(buildParseArgs(url, wantCookies));

  // Cookie 相关失败 → 自动降级重试（不带 Cookie）
  if (err && wantCookies && /cookie/i.test((stderr || '') + (err.message || ''))) {
    toolsModule.log('warn', 'Cookie 读取失败，自动无 Cookie 重试解析');
    ({ err, stdout, stderr } = await execYtdlp(buildParseArgs(url, false)));
    if (!err) {
      // 重试成功，在结果里注明
      try {
        const lines = stdout.trim().split('\n').filter(Boolean);
        const infos = lines.map((line) => JSON.parse(line));
        return { success: true, infos, cookieFallback: true };
      } catch (e) { /* fallthrough */ }
    }
  }

  if (err) {
    return { success: false, error: stderr || err.message };
  }
  try {
    const lines = stdout.trim().split('\n').filter(Boolean);
    const infos = lines.map((line) => JSON.parse(line));
    return { success: true, infos };
  } catch (parseErr) {
    return { success: false, error: '解析结果格式错误: ' + parseErr.message };
  }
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

  return new Promise((resolve) => {
    const taskId = `task_${++taskCounter}`;

    // 免费版：计入每日下载次数
    if (licenseModule.getLevel() === licenseModule.LEVELS.FREE) {
      licenseModule.incrementDailyCount();
    }

    // 输出模板（播放列表时文件名加数字索引）
    let outputTemplate = outputPath || path.join(config.downloadDir, '%(title)s.%(ext)s');
    if (playlistIndex) {
      const dir = path.dirname(outputTemplate);
      const base = path.basename(outputTemplate);
      outputTemplate = path.join(dir, `%(playlist_index)s.${base}`);
    }

    // 构建下载参数（withCookies 控制是否附加浏览器 Cookie，供失败重试复用）
    const wantCookies = config.useCookies && !config.privacyMode && config.cookieBrowser;
    function buildDownloadArgs(withCookies) {
      const args = ['--newline', '--progress', '--no-part', '-o', outputTemplate];

      // 音频模式：抽取音频并转 MP3
      if (audioOnly) {
        args.push('-x', '--audio-format', 'mp3', '--audio-quality', '0');
      } else if (format) {
        args.push('-f', format);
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

      // 播放列表
      if (playlistIndex) {
        args.push('--yes-playlist');
      }

      // 速度限制
      if (config.speedLimit !== 'unlimited') {
        args.push('--limit-rate', config.speedLimit);
      }
      // 代理
      if (config.proxy.enabled) {
        const proxyUrl = config.proxy.port
          ? `${config.proxy.type}://${config.proxy.server}:${config.proxy.port}`
          : `${config.proxy.type}://${config.proxy.server}`;
        args.push('--proxy', proxyUrl);
      }
      // Cookie —— 用 yt-dlp 内置浏览器读取
      if (withCookies) {
        args.push('--cookies-from-browser', config.cookieBrowser);
      }
      args.push(url);
      return args;
    }

    const proc = spawn(TOOLS.ytDlp, buildDownloadArgs(wantCookies), { cwd: config.downloadDir });
    downloadTasks.set(taskId, { proc, status: 'downloading', progress: 0, url, format, stderrBuf: '', usedCookies: wantCookies });
    toolsModule.log('info', `开始下载: ${url}`);

    // 进度解析（yt-dlp 输出 [download] xx.x% ...）
    proc.stdout.on('data', (data) => {
      const text = data.toString();
      const match = text.match(/\[download\]\s+([\d.]+)%/);
      if (match && mainWindow) {
        const percent = parseFloat(match[1]);
        downloadTasks.get(taskId).progress = percent;
        mainWindow.webContents.send('download:progress', { taskId, percent });
      }
      // 状态切换检测
      if (text.includes('[download]') && downloadTasks.get(taskId)?.status === 'downloading') {
        // 正常下载中
      } else if (text.includes('Merging') || text.includes('[Merger]')) {
        downloadTasks.get(taskId).status = 'merging';
        mainWindow.webContents.send('download:status', { taskId, status: 'merging' });
      }
    });

    proc.stderr.on('data', (data) => {
      const text = data.toString();
      const task = downloadTasks.get(taskId);
      if (task) task.stderrBuf = (task.stderrBuf + text).slice(-4000);
      console.error(`[yt-dlp ${taskId}]`, text);
    });

    proc.on('close', (code) => {
      const task = downloadTasks.get(taskId);
      if (!task) return;

      // Cookie 读取失败 → 自动无 Cookie 重试一次
      if (code !== 0 && task.usedCookies && /cookie/i.test(task.stderrBuf)) {
        toolsModule.log('warn', '下载因 Cookie 失败，自动无 Cookie 重试');
        task.usedCookies = false;
        task.status = 'downloading';
        task.stderrBuf = '';
        const retryProc = spawn(TOOLS.ytDlp, buildDownloadArgs(false), { cwd: config.downloadDir });
        task.proc = retryProc;
        retryProc.stdout.on('data', (data) => {
          const text = data.toString();
          const match = text.match(/\[download\]\s+([\d.]+)%/);
          if (match && mainWindow) {
            const percent = parseFloat(match[1]);
            task.progress = percent;
            mainWindow.webContents.send('download:progress', { taskId, percent });
          }
        });
        retryProc.stderr.on('data', (data) => {
          task.stderrBuf = (task.stderrBuf + data.toString()).slice(-4000);
        });
        retryProc.on('close', (retryCode) => {
          task.status = retryCode === 0 ? 'completed' : 'failed';
          if (retryCode === 0) task.progress = 100;
          if (mainWindow) {
            mainWindow.webContents.send('download:status', { taskId, status: task.status });
            mainWindow.webContents.send('download:progress', { taskId, percent: task.progress });
          }
          toolsModule.log(retryCode === 0 ? 'info' : 'error', `下载${retryCode === 0 ? '完成' : '失败'}: ${task.url}`);
          broadcastFloatballCount();
        });
        return;
      }

      task.status = code === 0 ? 'completed' : 'failed';
      if (mainWindow) {
        mainWindow.webContents.send('download:status', {
          taskId,
          status: task.status,
          exitCode: code,
        });
      }
      if (code === 0) {
        task.progress = 100;
        if (mainWindow) {
          mainWindow.webContents.send('download:progress', { taskId, percent: 100 });
        }
      }
      toolsModule.log(code === 0 ? 'info' : 'error', `下载${code === 0 ? '完成' : '失败'}: ${task.url}`);
      broadcastFloatballCount();
    });

    resolve({ success: true, taskId });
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

// 检测指定浏览器的 Cookie 是否可读（供设置页确认）
ipcMain.handle('cookies:extract', async (event, { browser } = {}) => {
  const browserName = browser || config.cookieBrowser || 'chrome';
  const installed = cookieModule.detectBrowsers();
  if (!installed[browserName]) {
    return { success: false, error: `未检测到 ${browserName} 浏览器，请确认已安装并登录目标网站` };
  }
  return {
    success: true,
    count: 0,
    note: 'Cookie 将在下载时通过浏览器自动读取（无需手动提取）',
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
  if (mainWindow) {
    mainWindow.show();
    mainWindow.focus();
  }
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
app.whenReady().then(() => {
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

  // 初始化授权与下载计数
  licenseModule.initLicense(path.join(APP_DATA_DIR, 'license.dat'));
  licenseModule.initDailyCounter(path.join(APP_DATA_DIR, 'daily.dat'));

  createWindow();

  // 初始化浏览器媒体嗅探（监听 webview 的网络响应）
  browserModule.initMediaSniffer(() => mainWindow);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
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
