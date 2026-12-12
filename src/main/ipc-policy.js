'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { AUTO_SELECTOR, normalizeSelector, selectorForHeight } = require('../shared/format-selection');

const MAIN = pathToFileURL(path.join(__dirname, '../renderer/index.html')).href;
const BALL = pathToFileURL(path.join(__dirname, '../renderer/floatball.html')).href;
const BALL_ACTIONS = new Set(['download:pauseAll', 'download:getActiveCount', 'floatball:showMain', 'floatball:toggle']);
const BROWSERS = ['chrome', 'firefox', 'edge', 'brave', 'vivaldi', 'opera'];
const MASK = '••••••••';

function assertAllowed(ok) {
  if (!ok) throw new Error('请求来源或参数未获许可');
}

function authorize(event, channel, mainWindow, floatBall) {
  const sender = event.sender;
  assertAllowed(sender && event.senderFrame && event.senderFrame === sender.mainFrame);
  if (sender === mainWindow?.webContents) assertAllowed(event.senderFrame.url === MAIN);
  else assertAllowed(sender === floatBall?.webContents && event.senderFrame.url === BALL && BALL_ACTIONS.has(channel));
}

function record(value, fields) {
  assertAllowed(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => fields.includes(key)));
}

function string(value, max = 16384) {
  return typeof value === 'string' && value.length <= max && !value.includes('\0');
}

function webURL(value) {
  if (!string(value) || !/^https?:\/\//i.test(value) || /[\r\n]/.test(value)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password;
  } catch { return false; }
}

function optional(value, choices) {
  assertAllowed(value === undefined || choices.includes(value));
}

function validateDownload(opts) {
  record(opts, ['url', 'title', 'thumb', 'duration', 'format', 'audioOnly', 'subtitleMode', 'subtitleLang',
    'embedThumbnail', 'playlistIndex']);
  assertAllowed(webURL(opts.url));
  if (opts.title !== undefined) assertAllowed(string(opts.title));
  if (opts.thumb) assertAllowed(webURL(opts.thumb));
  if (opts.duration !== undefined) assertAllowed(Number.isFinite(opts.duration) && opts.duration >= 0);
  for (const key of ['audioOnly', 'embedThumbnail', 'playlistIndex']) optional(opts[key], [true, false]);
  optional(opts.subtitleMode, ['none', 'subtitle', 'only-subtitle', 'auto']);
  optional(opts.subtitleLang, ['all', 'zh', 'en', 'fr', 'de', 'ja', 'ko', 'es']);
  const format = normalizeSelector(opts.format);
  if (format === AUTO_SELECTOR || format === 'bestaudio') return;
  const match = /\[height=(\d+)\]/.exec(format);
  assertAllowed(match && selectorForHeight(Number(match[1])) === format);
}

function publicConfig(config) {
  const server = config.licenseServer;
  return { ...config, licenseServer: { ...server, apiKey: server.apiKey ? MASK : '' } };
}

function mergeConfig(config, patch, dirs) {
  record(patch, ['theme', 'language', 'downloadDir', 'maxConcurrent', 'speedLimit', 'cookieBrowser',
    'preferMp4', 'privacyMode', 'playSound', 'useCookies', 'proxy', 'licenseServer']);
  optional(patch.language, ['zh', 'en']);
  optional(patch.theme, ['white', 'dark']);
  optional(patch.maxConcurrent, [1, 2, 3, 5]);
  optional(patch.speedLimit, ['unlimited', '1M', '2M', '4M', '8M', '50M', '100M']);
  optional(patch.cookieBrowser, BROWSERS);
  for (const key of ['useCookies', 'preferMp4', 'privacyMode', 'playSound']) optional(patch[key], [true, false]);
  if (patch.downloadDir !== undefined && patch.downloadDir !== config.downloadDir) {
    assertAllowed(dirs.has(patch.downloadDir));
  }
  const merged = { ...config, ...patch };
  if (patch.proxy !== undefined) {
    record(patch.proxy, ['enabled', 'server', 'port', 'type']);
    const p = { ...config.proxy, ...patch.proxy };
    assertAllowed(typeof p.enabled === 'boolean' && ['http', 'https', 'socks5'].includes(p.type));
    assertAllowed(string(p.server, 255) && (/^[\w.-]+$|^\[[\da-f:]+\]$/i.test(p.server) || (!p.server && !p.enabled)));
    assertAllowed(p.port === '' || (string(p.port, 5) && /^\d{1,5}$/.test(p.port) && +p.port > 0 && +p.port <= 65535));
    merged.proxy = p;
  }
  if (patch.licenseServer !== undefined) {
    record(patch.licenseServer, ['enabled', 'url', 'apiKey']);
    const server = { ...config.licenseServer, ...patch.licenseServer };
    assertAllowed(typeof server.enabled === 'boolean' && (webURL(server.url) || (server.url === '' && !server.enabled)));
    assertAllowed(string(server.apiKey, 4096) && !/[\r\n]/.test(server.apiKey));
    if (server.apiKey === MASK || patch.licenseServer.apiKey === undefined) {
      server.apiKey = server.url === config.licenseServer.url ? config.licenseServer.apiKey : '';
    }
    merged.licenseServer = server;
  }
  return merged;
}

function validateRename(op, apply) {
  record(op, ['type', 'value', 'replace', 'indexWidth', 'previewId']);
  assertAllowed(['add_head', 'add_tail', 'remove_head', 'remove_tail', 'replace', 'index_add', 'index_remove'].includes(op.type));
  assertAllowed(string(op.value, 255) && string(op.replace, 255));
  assertAllowed(Number.isInteger(op.indexWidth) && op.indexWidth >= 1 && op.indexWidth <= 10);
  if (apply) assertAllowed(typeof op.previewId === 'string' && /^[a-f0-9]{64}$/.test(op.previewId));
}

// Only a native dialog can grant new file access. Pin canonical paths so a
// replacement symlink cannot turn an approved location into a different one.
class Grants {
  constructor() {
    this.paths = new Map();
  }

  add(file) {
    this.paths.set(file, fs.realpathSync(file));
    return file;
  }

  has(file) {
    if (!this.paths.has(file)) return false;
    try { return fs.realpathSync(file) === this.paths.get(file); } catch { return false; }
  }
}

function validateConversion(job, grants) {
  record(job, ['jobId', 'input', 'outputDir', 'format', 'subtitle', 'subtitleMode', 'hwaccel']);
  assertAllowed(string(job.jobId, 64) && /^[\w-]+$/.test(job.jobId));
  assertAllowed(grants.inputs.has(job.input) && fs.statSync(job.input).isFile());
  if (job.outputDir !== undefined && job.outputDir !== '') assertAllowed(grants.dirs.has(job.outputDir));
  if (job.subtitle) assertAllowed(grants.subtitles.has(job.subtitle));
  assertAllowed(['mp4', 'mkv', 'avi', 'mov', 'mp3'].includes(job.format));
  optional(job.subtitleMode, ['none', 'soft', 'burn']);
  optional(job.hwaccel, ['none', 'auto']);
}

function outputAllowed(dataDir, dir) {
  try {
    if (!path.isAbsolute(dir) || !fs.statSync(dir).isDirectory()) return false;
    const real = fs.realpathSync(dir);
    const root = fs.realpathSync(dataDir);
    return ['cache', 'temp'].every(name => {
      const relative = path.relative(path.join(root, name), real);
      return relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative);
    });
  } catch { return false; }
}

function validateSimple(channel, arg) {
  if (channel === 'ytdlp:parse') assertAllowed(webURL(arg));
  if (channel === 'license:activate') assertAllowed(string(arg, 4096) && arg.trim());
  if (channel === 'cookies:extract') optional(arg?.browser, BROWSERS);
  if (channel === 'clean:run') {
    assertAllowed(Array.isArray(arg) && arg.length && arg.length <= 3 &&
      new Set(arg).size === arg.length && arg.every(id => ['temp', 'cache', 'recycle'].includes(id)));
  }
  if (/^(download|converter):(pause|resume|remove|retry|cancel)$/.test(channel)) {
    assertAllowed(string(arg, 64) && /^[a-f0-9-]{36}$/.test(arg));
  }
}

module.exports = { outputAllowed, authorize, validateSimple, assertAllowed, validateDownload, validateConversion,
  validateRename, mergeConfig, publicConfig, Grants };
