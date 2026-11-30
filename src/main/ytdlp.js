// Shared parsing/download options. Never return cookies or raw subprocess logs to the UI.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { engineDiagnostic, isSessionExpired } = require('./operation-log');

const BROWSERS = new Set(['chrome', 'edge', 'firefox', 'brave', 'opera', 'vivaldi']);
const activeContexts = new Set();
const INFO_FIELDS = ['id', 'title', 'duration', 'uploader', 'extractor_key', 'extractor'];
const FORMAT_FIELDS = ['format_id', 'height', 'width', 'ext', 'vbr', 'tbr', 'acodec', 'vcodec', 'format_note', 'filesize'];
// Project before crossing the process boundary: full info JSON can contain huge
// subtitle/fragment tables and signed media URLs that the selection UI never uses.
// yt-dlp's JSON conversion escapes text; a missing scalar becomes JSON null.
const PARSE_OUTPUT_TEMPLATE = '{' + [...INFO_FIELDS, 'thumbnail'].map(key => `"${key}":%(${key}|null)j`).join(',')
  + `,"formats":%(formats.:.{${[...FORMAT_FIELDS, 'has_drm'].join(',')}}|[])j}`;
const ERRORS = {
  BROWSER_EXTENSION_UPDATE_REQUIRED: ['Chrome 登录助手版本需要更新', '请在 Chrome 的 chrome://extensions 中重新加载 XGet YouTube 登录助手，然后打开扩展重新连接。若仍提示版本不匹配，请加载当前版本软件设置中打开的扩展文件夹。Chrome 无需关闭。'],
  BROWSER_AUTH_REVOKED: ['实时浏览器授权已撤销', '本次操作已停止。需要继续时，请在 Chrome 扩展中重新授权，并确认软件已开启 Cookie 且关闭隐私模式。'],
  BROWSER_EXTENSION_REQUIRED: ['Chrome 登录助手暂未连接', '请保持 Chrome 和 XGet 打开，已授权的助手会自动尝试恢复，请稍后重试。若持续未连接，打开扩展点击“授权 / 重新授权连接”；首次使用才需要先安装本机助手并加载扩展。'],
  BROWSER_EXTENSION_TIMEOUT: ['Chrome 登录助手没有及时响应', '请保持 Chrome 和 XGet 打开后重试。若持续没有响应，打开扩展点击“授权 / 重新授权连接”，无需反复安装本机助手。'],
  BROWSER_SITE_UNSUPPORTED: ['实时 Chrome 授权目前仅支持 YouTube', '其他网站请在设置中明确选择旧版数据库读取方式，或关闭 Cookie 后重试。'],
  BROWSER_AUTH_INVALID: ['浏览器返回的登录数据无法使用', '软件已停止本次请求。请更新登录助手扩展并重新授权；不要手动修改 Cookie。'],
  BROWSER_SETUP_FAILED: ['本机助手安装失败', '请确认完整安装包已安装且当前用户目录可写，再在设置中重试安装本机助手。'],
  SESSION_REAUTH_REQUIRED: ['登录状态已失效或网站要求重新验证', '保持 Chrome 打开，在 YouTube 重新登录或完成真人验证，确认同一视频能播放；点击 XGet 登录助手扩展中的“授权 / 重新授权连接”，然后返回软件重试。网络或账户限制也可能触发网站验证。'],
  INVALID_URL: ['链接无效', '请粘贴完整的 http 或 https 视频网址。'],
  TOOL_MISSING: ['缺少视频解析组件', '请重新安装完整安装包，检查安全软件是否隔离了 yt-dlp.exe。'],
  RUNTIME_MISSING: ['缺少 JavaScript 运行组件', '请重新安装完整安装包，检查安全软件是否隔离了 node.exe。'],
  FFMPEG_MISSING: ['缺少音视频合并组件', '所选画质可能需要分别下载视频和音频。请重新安装完整安装包，检查 FFmpeg 是否被安全软件隔离。'],
  FORMAT_UNAVAILABLE: ['所选画质或格式当前不可用', '软件没有自动降低清晰度。请重新解析并选择其他画质，或确认网站当前向该账户提供所选画质。'],
  NO_MEDIA_FORMATS: ['未能取得可下载的音视频格式', '请在浏览器中打开同一链接，确认能播放后再回到软件重新解析。'],
  COOKIE_BROWSER: ['浏览器设置无效', '请打开设置，重新选择用于读取 Cookie 的浏览器并保存。'],
  COOKIE_LOCKED: ['无法读取浏览器 Cookie，文件可能正被占用', '请手动完全退出所选浏览器（包括后台进程），然后重试。软件不会自动关闭浏览器。'],
  COOKIE_DECRYPT: ['无法解密浏览器 Cookie', '浏览器的加密保护或运行账户可能不兼容。请更新解析组件，或选择已登录的受支持浏览器；不要关闭浏览器安全保护。'],
  COOKIE_MISSING: ['没有找到所选浏览器的 Cookie', '请确认当前 Windows 用户在所选浏览器中访问过该网站，然后完全退出浏览器再试。'],
  AUTH_REQUIRED: ['网站要求登录或验证真人', '请先在浏览器中确认视频能播放，再在设置中启用“使用浏览器 Cookie”、选择该浏览器并关闭隐私模式。保存后完全退出浏览器，再点解析。'],
  RUNTIME_FAILED: ['视频站点的脚本验证未完成', '请确认运行组件未被安全软件阻止；站点可能已更新，需要更新 yt-dlp 及其脚本组件。'],
  TIMEOUT: ['解析等待超时', '请检查网络和代理是否可用，然后重试。'],
  NETWORK: ['无法连接视频网站', '请检查网络及代理设置。浏览器能播放不一定代表软件使用了相同代理。'],
  UNAVAILABLE: ['视频不可用或受访问限制', '请确认链接正确，且当前账户和地区有权访问该视频。'],
  OUTPUT_INVALID: ['解析器没有返回有效的视频信息', '请重试；若持续出现，请更新解析组件。'],
  OUTPUT_TOO_LARGE: ['解析器返回的数据超过处理上限', '请更新软件后重试；若仍出现，请反馈错误编号 OUTPUT_TOO_LARGE 和软件版本，以便检查异常大的视频信息。'],
  DOWNLOAD_OUTPUT_INVALID: ['下载未生成符合要求的成品', '请重新解析链接并确认画质和音视频格式，或检查 FFprobe 组件后重试。'],
  OUTPUT_WRITE_FAILED: ['无法保存下载成品', '请检查保存目录权限、文件系统和磁盘空间后重试。'],
  SUBTITLE_UNAVAILABLE: ['站点未提供所选字幕', '请选择其他语言，或尝试站点自动字幕。'],
  PLAYLIST_PREVIEW_REQUIRED: ['识别到播放列表，请先预览', '在批量下载中选择“播放列表”，确认条目后再提交。'],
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
function usesExtension(config) {
  return wantsCookies(config) && config.cookieBrowser === 'chrome' && config.cookieSource === 'extension';
}

async function prepareCookies(context, url, config, provider) {
  if (!usesExtension(config)) return undefined;
  if (!provider) throw Object.assign(new Error('BROWSER_EXTENSION_REQUIRED'), { code: 'BROWSER_EXTENSION_REQUIRED' });
  return context.writeCookies(await provider(url));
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

function commonArgs(config, tools, cookieFile) {
  const args = [
    '--ignore-config', '--no-cache-dir', '--no-remote-components', '--encoding', 'utf-8',
    '--no-js-runtimes', '--js-runtimes', `node:${tools.node}`,
    '--ffmpeg-location', path.dirname(tools.ffmpeg),
  ];
  if (config.proxy?.enabled) {
    const proxy = config.proxy;
    args.push('--proxy', `${proxy.type}://${proxy.server}${proxy.port ? ':' + proxy.port : ''}`);
  }
  if (usesExtension(config)) {
    if (!cookieFile) throw Object.assign(new Error('BROWSER_EXTENSION_REQUIRED'), { code: 'BROWSER_EXTENSION_REQUIRED' });
    args.push('--cookies', cookieFile);
  } else if (wantsCookies(config)) args.push('--cookies-from-browser', config.cookieBrowser);
  // Resolution must win over container preference, including automatic downloads.
  if (config.preferMp4) args.push('--format-sort', 'res,ext:mp4:m4a');
  return args;
}

function classifyError(error, stderr = '', config = {}, { formatSelected = false, reason: previousReason } = {}) {
  if (usesExtension(config) && error?.name === 'AbortError') return failure('BROWSER_AUTH_REVOKED');
  if (ERRORS[error?.code] && /^(BROWSER_|SESSION_)/.test(error.code)) return failure(error.code);
  if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return failure('OUTPUT_TOO_LARGE');
  // Only inspect raw text in memory. It can contain URLs, headers and local profile paths.
  const diagnostic = engineDiagnostic(error, stderr);
  const { text } = diagnostic;
  const reason = previousReason ?? diagnostic.reason;
  const fail = code => ({ ...failure(code), reason });
  if (usesExtension(config) && reason === 'SESSION_EXPIRED') return fail('SESSION_REAUTH_REQUIRED');
  if (/could not copy.*cookie|cookie.*(?:locked|being used)|database is locked|permission denied.*cookies/i.test(text)) return fail('COOKIE_LOCKED');
  if (/decrypt|DPAPI|app.bound|v20 cookie/i.test(text)) return fail('COOKIE_DECRYPT');
  if (/could not find.*cookie|(?:cookie|profile).*does not exist|no such file.*cookie/i.test(text)) return fail('COOKIE_MISSING');
  if (reason === 'PROXY_AUTH') return fail('NETWORK');
  if (reason === 'LOGIN_REQUIRED' || reason === 'SESSION_EXPIRED') {
    if (usesExtension(config)) return { ...fail('SESSION_REAUTH_REQUIRED'), error: ERRORS.AUTH_REQUIRED[0] };
    const result = fail('AUTH_REQUIRED');
    if (config.cookieSource === 'extension' && config.cookieBrowser === 'chrome') {
      const settings = config.privacyMode ? '关闭隐私模式并启用浏览器 Cookie' : '启用浏览器 Cookie';
      result.action = `请在浏览器中打开同一链接并按网站提示完成验证。对于 YouTube 链接，可保持 Chrome 打开，在设置中${settings}，保存并授权登录助手后再解析。`;
    } else if (wantsCookies(config)) result.action = '已尝试使用所选浏览器 Cookie，但网站仍要求验证。请在该浏览器确认登录和播放正常，完全退出后重试；也可能存在网络或账户访问限制。';
    else if (config.privacyMode) result.action = '隐私模式禁止读取浏览器 Cookie。若希望使用登录状态，请在设置中关闭隐私模式、启用 Cookie 并选择浏览器；保存后完全退出浏览器再试。';
    return result;
  }
  if (reason === 'FORMAT_UNAVAILABLE') return fail(formatSelected ? 'FORMAT_UNAVAILABLE' : 'NO_MEDIA_FORMATS');
  if (/ffmpeg.*(?:not found|not installed)|(?:not found|not installed).*ffmpeg/i.test(text)) return fail('FFMPEG_MISSING');
  if (/no supported javascript|javascript runtime|n challenge|nsig extraction|signature solving|challenge solving/i.test(text)) return fail('RUNTIME_FAILED');
  if (error?.killed || error?.code === 'ETIMEDOUT' || /timed out|timeout/i.test(text)) return fail('TIMEOUT');
  if (/proxyerror|unable to download webpage|connection|network is unreachable|name resolution|certificate verify failed|HTTP Error (403|407|429|5\d\d)/i.test(text)) return fail('NETWORK');
  if (/video unavailable|private video|not available|has been removed|copyright/i.test(text)) return fail('UNAVAILABLE');
  if (['ENOENT', 'EACCES', 'EPERM'].includes(error?.code)) return fail('START_FAILED');
  return fail('UNKNOWN');
}

function createContext() {
  const base = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(base, 'xget-ytdlp-'));
  const env = { ...process.env, TEMP: dir, TMP: dir, TMPDIR: dir };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  const context = {
    env,
    writeCookies(text) {
      const target = path.join(dir, 'cookies.txt');
      fs.writeFileSync(target, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      return target;
    },
    cleanup() {
      // Only remove the directory created by this invocation, never the user's temp root.
      if (!fs.existsSync(dir)) { activeContexts.delete(context); return; }
      if (fs.realpathSync(dir) !== dir || path.dirname(dir) !== base || !path.basename(dir).startsWith('xget-ytdlp-')) throw new Error('Unsafe temporary path');
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      activeContexts.delete(context);
    },
  };
  activeContexts.add(context);
  return context;
}

function cleanupAllContexts() {
  for (const context of activeContexts) {
    try { context.cleanup(); } catch { console.warn('[yt-dlp] TEMP_CLEANUP_FAILED'); }
  }
}

function publicInfo(info) {
  if (!info || typeof info !== 'object' || Array.isArray(info) || typeof info.title !== 'string') throw new Error('Invalid metadata');
  const pick = (obj, fields) => Object.fromEntries(fields.filter(key => ['string', 'number', 'boolean'].includes(typeof obj[key])).map(key => [key, obj[key]]));
  const result = pick(info, INFO_FIELDS);
  try {
    const url = new URL(info.thumbnail);
    if (['http:', 'https:'].includes(url.protocol)) result.thumbnail = url.href;
  } catch { /* Thumbnail is optional. */ }
  result.formats = (Array.isArray(info.formats) ? info.formats : []).filter(f => f && typeof f === 'object' && !f.has_drm).map(f => pick(f, FORMAT_FIELDS));
  return result;
}

async function parse(url, config, tools, dependencies = {}) {
  const invalid = validate(url, config, tools, dependencies.exists);
  if (invalid) return invalid;
  let context;
  try {
    context = (dependencies.createContext || createContext)();
    const cookieFile = usesExtension(config) ? await prepareCookies(context, url, config, dependencies.cookieProvider) : undefined;
    const args = [...commonArgs(config, tools, cookieFile), '--skip-download', '--print', PARSE_OUTPUT_TEMPLATE, '--no-playlist', '--socket-timeout', '20'];
    args.push('--', url);
    const { error, stdout, stderr } = await new Promise(resolve => {
      (dependencies.execFile || execFile)(tools.ytDlp, args, {
        maxBuffer: 10 * 1024 * 1024, timeout: 60000, windowsHide: true, encoding: 'utf8', env: context.env, signal: dependencies.signal,
      }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
    });
    if (error) return classifyError(error, stderr, config);
    try {
      const infos = stdout.trim().split(/\r?\n/).filter(Boolean).map(line => publicInfo(JSON.parse(line)));
      return infos.length ? { success: true, infos } : failure('OUTPUT_INVALID');
    } catch { return failure('OUTPUT_INVALID'); }
  } catch (error) {
    return classifyError(error, '', config);
  } finally {
    try { context?.cleanup(); } catch { console.warn('[yt-dlp] TEMP_CLEANUP_FAILED'); }
  }
}

module.exports = { parse, validate, commonArgs, wantsCookies, usesExtension, prepareCookies, classifyError, isSessionExpired, createContext, cleanupAllContexts, publicInfo, failure, PARSE_OUTPUT_TEMPLATE };
