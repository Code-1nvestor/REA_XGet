/**
 * XGet Clone - Preload 脚本
 * 安全桥接渲染进程与主进程，暴露受限 API
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  browserAuth: {
    status: () => ipcRenderer.invoke('browserAuth:status'),
    install: () => ipcRenderer.invoke('browserAuth:install'),
    openFolder: () => ipcRenderer.invoke('browserAuth:openFolder'),
    revoke: () => ipcRenderer.invoke('browserAuth:revoke'),
  },
  // 配置
  config: {
    get: () => ipcRenderer.invoke('config:get'),
    set: (patch) => ipcRenderer.invoke('config:set', patch),
    chooseDir: () => ipcRenderer.invoke('config:chooseDir'),
  },
  // 剪贴板
  clipboard: {
    read: () => ipcRenderer.invoke('clipboard:read'),
    hasUrl: () => ipcRenderer.invoke('clipboard:hasUrl'),
  },
  // 系统操作
  shell: {
    openPath: (p) => ipcRenderer.invoke('shell:openPath', p),
    showItemInFolder: (p) => ipcRenderer.invoke('shell:showItemInFolder', p),
  },
  // yt-dlp 解析
  ytdlp: {
    parse: (url) => ipcRenderer.invoke('ytdlp:parse', url),
  },
  // 下载管理
  download: {
    start: (opts) => ipcRenderer.invoke('download:start', opts),
    list: () => ipcRenderer.invoke('download:list'),
    pause: (taskId) => ipcRenderer.invoke('download:pause', taskId),
    retry: (taskId) => ipcRenderer.invoke('download:retry', taskId),
    remove: (taskId) => ipcRenderer.invoke('download:remove', taskId),
    locate: (taskId, index) => ipcRenderer.invoke('download:locate', taskId, index),
    previewPlaylist: (url, offset) => ipcRenderer.invoke('download:previewPlaylist', url, offset),
    pauseAll: () => ipcRenderer.invoke('download:pauseAll'),
    getActiveCount: () => ipcRenderer.invoke('download:getActiveCount'),
    onChange: (cb) => ipcRenderer.on('download:change', (e, data) => cb(data)),
    onStatus: (cb) => ipcRenderer.on('download:status', (e, data) => cb(data)),
    onCount: (cb) => ipcRenderer.on('download:count', (e, data) => cb(data)),
  },
  // 工具检测 + 辅助工具
  tools: {
    check: () => ipcRenderer.invoke('tools:check'),
    // 批量重命名
    renameChooseDir: () => ipcRenderer.invoke('rename:chooseDir'),
    renamePreview: (dir, op) => ipcRenderer.invoke('rename:preview', dir, op),
    renameApply: (dir, op, files) => ipcRenderer.invoke('rename:apply', dir, op, files),
    // 系统清理
    cleanScan: () => ipcRenderer.invoke('clean:scan'),
    cleanRun: (categories) => ipcRenderer.invoke('clean:run', categories),
    // 诊断
    diagnoseRun: () => ipcRenderer.invoke('diagnose:run'),
    diagnoseExportLog: () => ipcRenderer.invoke('diagnose:exportLog'),
    // 运行日志
    logGet: () => ipcRenderer.invoke('log:get'),
    logClear: () => ipcRenderer.invoke('log:clear'),
  },
  // Cookie 检测
  cookies: {
    extract: (opts) => ipcRenderer.invoke('cookies:extract', opts),
    detectBrowsers: () => ipcRenderer.invoke('cookies:detectBrowsers'),
  },
  // 系统代理检测
  getSystemProxy: () => ipcRenderer.invoke('proxy:getSystem'),
  // 视频转换器
  converter: {
    addFiles: () => ipcRenderer.invoke('converter:addFiles'),
    addFolder: () => ipcRenderer.invoke('converter:addFolder'),
    chooseSubtitle: () => ipcRenderer.invoke('converter:chooseSubtitle'),
    probe: (filePath) => ipcRenderer.invoke('converter:probe', filePath),
    start: (job) => ipcRenderer.invoke('converter:start', job),
    cancel: (taskId) => ipcRenderer.invoke('converter:cancel', taskId),
    cancelAll: () => ipcRenderer.invoke('converter:cancelAll'),
    openOutput: (dir) => ipcRenderer.invoke('converter:openOutput', dir),
    onProgress: (cb) => ipcRenderer.on('converter:progress', (e, data) => cb(data)),
  },
  // 内嵌浏览器
  browser: {
    getMedia: () => ipcRenderer.invoke('browser:getMedia'),
    clearMedia: () => ipcRenderer.invoke('browser:clearMedia'),
    onMediaDetected: (cb) => ipcRenderer.on('browser:mediaDetected', (e, data) => cb(data)),
  },
  // 悬浮球
  floatball: {
    toggle: () => ipcRenderer.invoke('floatball:toggle'),
    getState: () => ipcRenderer.invoke('floatball:getState'),
    pauseAll: () => ipcRenderer.invoke('download:pauseAll'),
    showMain: () => ipcRenderer.invoke('floatball:showMain'),
  },
  // 授权 / 付费
  license: {
    get: () => ipcRenderer.invoke('license:get'),
    activate: (code) => ipcRenderer.invoke('license:activate', code),
    refreshOnline: () => ipcRenderer.invoke('license:refreshOnline'),
  },
});
