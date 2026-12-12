// Shared parsing/download options. Never export cookies or return raw subprocess logs to the UI.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('node:child_process');
const { launch, childEnv } = require('./process-control');

const BROWSERS = new Set(['chrome', 'edge', 'firefox', 'brave', 'opera', 'vivaldi']);
const ERRORS = {
  FFPROBE_MISSING: ['缺少成品校验组件', '请检查 resources/ffmpeg/ffprobe.exe 是否存在。'],
  OUTPUT_MISSING: ['未找到本次任务的有效成品', '请检查磁盘空间及下载目录权限后重试。'],
  OUTPUT_FAILED: ['无法保存下载文件', '请检查下载目录、剩余空间以及文件是否被占用。'],
  MEDIA_INVALID: ['成品校验失败', '无法读取时长、所需音视频轨道或音频格式，请检查 FFprobe 后重试。'],
  MEDIA_INCOMPLETE: ['成品时长不足', '请检查网络及可用磁盘空间后重试。'],
  HEIGHT_MISMATCH: ['成品分辨率与所选画质不符', '请重新解析，选择可用画质。'],
  SUBTITLE_MISSING: ['未找到所选字幕', '请尝试其他语言或检查视频是否提供字幕。'],
  CANCELLED: ['任务已停止', '可从列表恢复。'],
  INVALID_URL: ['链接无效', '请粘贴完整的 http 或 https 视频网址。'],
  TOOL_MISSING: ['缺少视频解析组件', '请重新安装完整安装包，检查安全软件是否隔离了 yt-dlp.exe。'],
  RUNTIME_MISSING: ['缺少 JavaScript 运行组件', '请重新安装完整安装包，检查安全软件是否隔离了 node.exe。'],
  FFMPEG_MISSING: ['缺少音视频合并组件', '所选画质可能需要分别下载视频和音频。请重新安装完整安装包，检查 FFmpeg 是否被安全软件隔离。'],
  FORMAT_UNAVAILABLE: ['所选画质或格式当前不可用', '软件没有自动降低清晰度。请重新解析并选择其他画质，或确认网站当前向该账户提供所选画质。'],
  COOKIE_BROWSER: ['浏览器设置无效', '请打开设置，重新选择用于读取 Cookie 的浏览器并保存。'],
  COOKIE_LOCKED: ['无法读取浏览器 Cookie，文件可能正被占用', '请手动完全退出所选浏览器（包括后台进程），然后重试。软件不会自动关闭浏览器。'],
  COOKIE_DECRYPT: ['无法解密浏览器 Cookie', '浏览器的加密保护或运行账户可能不兼容。请更新解析组件，或选择已登录的受支持浏览器；不要关闭浏览器安全保护。'],
  COOKIE_MISSING: ['没有找到所选浏览器的 Cookie', '请确认当前 Windows 用户在所选浏览器中访问过该网站，然后完全退出浏览器再试。'],
  AUTH_REQUIRED: ['网站要求登录或验证真人', '请先在浏览器中确认视频能播放，再在设置中启用“使用浏览器 Cookie”、选择该浏览器并关闭隐私模式。保存后完全退出浏览器，再点解析。'],
  RUNTIME_FAILED: ['视频站点的脚本验证未完成', '请确认运行组件未被安全软件阻止；站点可能已更新，需要更新 yt-dlp 及其脚本组件。'],
  TIMEOUT: ['解析等待超时', '请检查网络和代理是否可用，然后重试。'],
  DOWNLOAD_TIMEOUT: ['下载或合并长时间没有进展', '请检查网络和磁盘后重试，已下载的片段将保留。'],
  NETWORK: ['无法连接视频网站', '请检查网络及代理设置。浏览器能播放不一定代表软件使用了相同代理。'],
  UNAVAILABLE: ['视频不可用或受访问限制', '请确认链接正确，且当前账户和地区有权访问该视频。'],
  OUTPUT_INVALID: ['解析器没有返回有效的视频信息', '请重试；若持续出现，请更新解析组件。'],
  START_FAILED: ['无法启动视频解析组件', '请检查安装目录权限，以及安全软件是否阻止了程序运行。'],
  UNKNOWN: ['视频处理失败', '请检查链接、网络和 Cookie 设置后重试；若仍失败，请提供此错误编号和软件版本。'],
};

function failure(code) {
  const [error, action] = ERRORS[code] || ERRORS.UNKNOWN;
  return { success: false, code, error, action };
}

function wantsCookies(config) {
  return !!(config.useCookies && !config.privacyMode);
}

function validate(url, config, tools, exists = fs.existsSync) {
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return failure('INVALID_URL');
  } catch { return failure('INVALID_URL'); }
  if (!tools.ytDlp || !exists(tools.ytDlp)) return failure('TOOL_MISSING');
  if (!tools.node || !exists(tools.node)) return failure('RUNTIME_MISSING');
  if (wantsCookies(config) && !BROWSERS.has(config.cookieBrowser)) return failure('COOKIE_BROWSER');
  return null;
}

function commonArgs(config, tools) {
  const args = [
    '--ignore-config', '--no-plugin-dirs', '--no-cache-dir', '--no-remote-components', '--encoding', 'utf-8',
    '--no-js-runtimes', '--js-runtimes', `node:${tools.node}`,
    '--ffmpeg-location', path.dirname(tools.ffmpeg),
  ];
  if (config.proxy?.enabled) {
    const proxy = config.proxy;
    args.push('--proxy', `${proxy.type}://${proxy.server}${proxy.port ? ':' + proxy.port : ''}`);
  }
  if (wantsCookies(config)) args.push('--cookies-from-browser', config.cookieBrowser);
  // Resolution must win over container preference, including automatic downloads.
  if (config.preferMp4) args.push('--format-sort', 'res,ext:mp4:m4a');
  return args;
}

function classifyError(error, stderr = '', config = {}) {
  // Only inspect raw text in memory. It can contain URLs, headers and local profile paths.
  const text = `${stderr}\n${error?.message || ''}`;
  if (/could not copy.*cookie|cookie.*(?:locked|being used)|database is locked|permission denied.*cookies/i.test(text)) return failure('COOKIE_LOCKED');
  if (/decrypt|DPAPI|app.bound|v20 cookie/i.test(text)) return failure('COOKIE_DECRYPT');
  if (/could not find.*cookie|(?:cookie|profile).*does not exist|no such file.*cookie/i.test(text)) return failure('COOKIE_MISSING');
  if (/requested format.*not available|no video formats found|no suitable formats/i.test(text)) return failure('FORMAT_UNAVAILABLE');
  if (/ffmpeg.*(?:not found|not installed)|(?:not found|not installed).*ffmpeg/i.test(text)) return failure('FFMPEG_MISSING');
  if (/sign in|not a bot|login.required|use --cookies|authentication required/i.test(text)) {
    const result = failure('AUTH_REQUIRED');
    if (wantsCookies(config)) result.action = '已尝试使用所选浏览器 Cookie，但网站仍要求验证。请在该浏览器确认登录和播放正常，完全退出后重试；也可能存在网络或账户访问限制。';
    else if (config.privacyMode) result.action = '隐私模式禁止读取浏览器 Cookie。若希望使用登录状态，请在设置中关闭隐私模式、启用 Cookie 并选择浏览器；保存后完全退出浏览器再试。';
    return result;
  }
  if (/no supported javascript|javascript runtime|n challenge|nsig extraction|signature solving|challenge solving/i.test(text)) return failure('RUNTIME_FAILED');
  if (error?.killed || error?.code === 'ETIMEDOUT' || /timed out|timeout/i.test(text)) return failure('TIMEOUT');
  if (/proxyerror|unable to download webpage|connection|network is unreachable|name resolution|certificate verify failed|HTTP Error (403|407|429|5\d\d)/i.test(text)) return failure('NETWORK');
  if (/video unavailable|private video|not available|has been removed|copyright/i.test(text)) return failure('UNAVAILABLE');
  if (['ENOENT', 'EACCES', 'EPERM'].includes(error?.code)) return failure('START_FAILED');
  return failure('UNKNOWN');
}

function createContext(tempRoot) {
  if (tempRoot) {
    fs.mkdirSync(tempRoot, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(tempRoot).isDirectory()) throw new Error('Unsafe temporary root');
  }
  const base = fs.realpathSync(tempRoot || os.tmpdir());
  const dir = fs.mkdtempSync(path.join(base, 'xget-ytdlp-'));
  function cleanup() {
    // Only remove the directory created by this invocation, never the user's temp root.
    if (!fs.existsSync(dir)) return;
    if (fs.realpathSync(dir) !== dir || path.dirname(dir) !== base || !path.basename(dir).startsWith('xget-ytdlp-')) throw new Error('Unsafe temporary path');
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
  try {
    fs.writeFileSync(path.join(dir, '.xget-owner.json'), JSON.stringify({
      pid: process.pid, name: path.basename(dir),
    }), { flag: 'wx', mode: 0o600 });
    const env = { ...childEnv(), TEMP: dir, TMP: dir, TMPDIR: dir };
    return { env, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

// Node's execFile timeout terminates only the immediate child. Keep the same
// bounded capture contract while managing the entire yt-dlp process group.
function capture(file, args, options, callback) {
  const job = launch(options.spawn || spawn, file, args, options);
  const chunks = [];
  let size = 0, stderr = '', error;
  job.proc.once('error', err => { error = err; });
  job.proc.stdout.on('data', bytes => {
    size += bytes.length;
    if (size > options.maxBuffer) job.stop('OUTPUT_INVALID');
    else chunks.push(bytes);
  });
  job.proc.stderr.on('data', bytes => { stderr = (stderr + bytes).slice(-8000); });
  job.proc.once('close', code => {
    const failure = error || (code === 0 ? null : { code });
    callback(failure, Buffer.concat(chunks).toString('utf8'), stderr, job.reason);
  });
}

function publicInfo(info) {
  if (!info || typeof info !== 'object' || Array.isArray(info) || typeof info.title !== 'string') throw new Error('Invalid metadata');
  const pick = (obj, fields) => Object.fromEntries(fields.filter(key => ['string', 'number', 'boolean'].includes(typeof obj[key])).map(key => [key, obj[key]]));
  const result = pick(info, ['id', 'title', 'duration', 'uploader', 'extractor_key', 'extractor']);
  try {
    const url = new URL(info.thumbnail);
    if (['http:', 'https:'].includes(url.protocol)) result.thumbnail = url.href;
  } catch { /* Thumbnail is optional. */ }
  result.formats = (Array.isArray(info.formats) ? info.formats : []).filter(f => f && typeof f === 'object' && !f.has_drm).map(f => pick(f, ['format_id', 'height', 'width', 'ext', 'vbr', 'tbr', 'acodec', 'vcodec', 'format_note', 'filesize']));
  return result;
}

async function parse(url, config, tools, dependencies = {}) {
  const invalid = validate(url, config, tools, dependencies.exists);
  if (invalid) return invalid;
  let context;
  try {
    context = (dependencies.createContext || createContext)(config.tempRoot);
    const args = [...commonArgs(config, tools), '--skip-download', '--dump-json', '--no-playlist', '--socket-timeout', '20'];
    args.push('--', url);
    const { error, stdout, stderr, reason } = await new Promise(resolve => {
      (dependencies.execFile || capture)(tools.ytDlp, args, {
        maxBuffer: 10 * 1024 * 1024, timeout: 60000, env: context.env, signal: dependencies.signal,
        spawn: dependencies.spawn,
      }, (error, stdout, stderr, reason) => resolve({ error, stdout, stderr, reason }));
    });
    if (reason) return failure(reason);
    if (error) return classifyError(error, stderr, config);
    try {
      const infos = stdout.trim().split(/\r?\n/).filter(Boolean).map(line => publicInfo(JSON.parse(line)));
      return infos.length ? { success: true, infos } : failure('OUTPUT_INVALID');
    } catch { return failure('OUTPUT_INVALID'); }
  } catch (error) {
    if (dependencies.signal?.aborted) return failure('CANCELLED');
    return classifyError(error, '', config);
  } finally {
    try { context?.cleanup(); } catch { console.warn('[yt-dlp] TEMP_CLEANUP_FAILED'); }
  }
}

module.exports = { parse, validate, commonArgs, wantsCookies, classifyError, createContext, publicInfo, failure };
