'use strict';

const fs = require('fs');
const path = require('path');
const { StringDecoder } = require('string_decoder');
const formats = require('../shared/format-selection');
const { diagnosticReason } = require('./operation-log');

const OUTPUT_MARKER = 'XGET_RESULT ';
const PROGRESS_MARKER = 'XGET_PROGRESS ';
const SUBTITLE_EXTENSIONS = new Set(['ass', 'dfxp', 'json3', 'lrc', 'sami', 'sbv', 'scc', 'smi', 'srt', 'srv1', 'srv2', 'srv3', 'ssa', 'stl', 'ttml', 'vtt', 'xml']);
const SUB_LANGS = { all: 'all,-live_chat', zh: 'zh.*', en: 'en.*', fr: 'fr.*', de: 'de.*', ja: 'ja.*', ko: 'ko.*', es: 'es.*' };
const REASON_MESSAGES = {
  DISK_FULL: ['保存位置的磁盘空间不足', '清理空间后重试，或重新提交任务并选择另一个下载目录。'],
  FILE_PERMISSION: ['无法写入保存位置', '请确认保存目录可写，或重新提交任务并选择另一个下载目录。'],
  MERGE_FAILED: ['音视频合并失败', '请检查下载盘空间和 FFmpeg 组件，然后重试。'],
  HTTP_429: ['网站限制了请求频率', '等待一段时间后重试。'],
};

function prepareRequest(opts, config, tools, ytdlp, fileExists = fs.existsSync) {
  const url = opts?.url;
  const invalid = ytdlp.validate(url, config, tools);
  if (invalid) return invalid;
  const address = new URL(url);
  if (/(^|\.)youtube\.com$/i.test(address.hostname) && /^\/playlist\/?$/.test(address.pathname)) {
    return ytdlp.failure('PLAYLIST_PREVIEW_REQUIRED');
  }
  const subtitleMode = ['subtitle', 'only-subtitle', 'auto'].includes(opts.subtitleMode) ? opts.subtitleMode : 'none';
  const subtitleLang = Object.hasOwn(SUB_LANGS, opts.subtitleLang) ? opts.subtitleLang : 'zh';
  const audioOnly = opts.audioOnly === true;
  let format;
  try { format = subtitleMode === 'only-subtitle' ? 'best' : formats.normalizeSelector(opts.format, audioOnly); }
  catch { return ytdlp.failure('FORMAT_UNAVAILABLE'); }
  const needsMerge = subtitleMode !== 'only-subtitle' && !audioOnly && format.includes('+');
  if (subtitleMode !== 'only-subtitle' && (audioOnly || needsMerge) && !fileExists(tools.ffmpeg)) {
    return ytdlp.failure('FFMPEG_MISSING');
  }
  return {
    success: true,
    request: {
      url, format, audioOnly, subtitleMode, subtitleLang,
      title: typeof opts.title === 'string' ? opts.title.slice(0, 400) : '',
      thumb: typeof opts.thumb === 'string' ? opts.thumb.slice(0, 3000) : '',
      duration: Number.isFinite(opts.duration) && opts.duration >= 0 ? opts.duration : 0,
      embedThumbnail: opts.embedThumbnail === true,
      playlistPosition: Number.isSafeInteger(opts.playlistPosition) && opts.playlistPosition > 0 ? opts.playlistPosition : null,
      downloadDir: config.downloadDir,
      browserAuth: ytdlp.usesExtension(config),
    },
  };
}

function buildArgs(request, config, dir, commonArgs) {
  const { url, format, audioOnly, subtitleMode, subtitleLang, playlistPosition } = request;
  const indexed = playlistPosition ? `${String(playlistPosition).padStart(3, '0')}.` : '';
  const quality = audioOnly || format === 'bestaudio' ? 'audio' : '%(height)sp';
  const filename = `${indexed}%(title).140B [%(id).48B] [${quality}].%(ext)s`;
  const output = path.join(dir.replace(/%/g, '%%'), filename);
  const args = [
    ...commonArgs, '--newline', '--progress', '--progress-delta', '0.5',
    '--progress-template', `download:${PROGRESS_MARKER}%(progress.status)s\t%(progress._percent)s\t%(progress.speed)s`,
    '--no-simulate', '--no-overwrites', '--windows-filenames', '-o', output, '-f', format,
  ];
  if (subtitleMode !== 'only-subtitle' && !audioOnly && format.includes('+')) {
    args.push('--merge-output-format', config.preferMp4 ? 'mp4/mkv' : 'mkv');
  }
  if (audioOnly && subtitleMode !== 'only-subtitle') args.push('-x', '--audio-format', 'mp3', '--audio-quality', '0');
  if (subtitleMode === 'only-subtitle') args.push('--skip-download');
  if (subtitleMode !== 'none') {
    args.push(subtitleMode === 'auto' ? '--write-auto-subs' : '--write-subs', '--sub-langs', SUB_LANGS[subtitleLang] || SUB_LANGS.zh);
  }
  if (request.embedThumbnail && subtitleMode !== 'only-subtitle') args.push('--embed-thumbnail');
  if (config.speedLimit && config.speedLimit !== 'unlimited') args.push('--limit-rate', config.speedLimit);
  args.push('--print', `after_move:${OUTPUT_MARKER}%(filepath)j`, '--no-playlist', '--playlist-items', '1', '--match-filters', '!playlist_index', '--', url);
  return args;
}

function runProcess(spawn, exe, args, options, control) {
  return new Promise(resolve => {
    const { signal, status, progress } = control;
    signal.throwIfAborted();
    const child = spawn(exe, args, options);
    const decoder = new StringDecoder('utf8');
    const results = new Set();
    let startError, output = '', stderr = '', authReason, reason = 'NONE';

    function readLine(line) {
      if (line.startsWith(OUTPUT_MARKER)) {
        try { results.add(JSON.parse(line.slice(OUTPUT_MARKER.length))); } catch { /* Missing output is handled on close. */ }
        return;
      }
      if (line.startsWith(PROGRESS_MARKER)) {
        const [phase, percent, bytesPerSecond] = line.slice(PROGRESS_MARKER.length).split('\t');
        if (phase === 'downloading') progress(parseFloat(percent), parseFloat(bytesPerSecond));
        if (phase === 'finished') progress(100, null);
        return;
      }
      if (line.includes('[Merger]')) status('merging');
    }

    const abort = () => { try { child.kill('SIGKILL'); } catch { /* Wait for close before releasing the stage. */ } };
    child.once('error', error => { startError = error; });
    child.once('spawn', () => status('downloading'));
    child.stdout.on('data', data => {
      const lines = (output + decoder.write(data)).split(/\r?\n/);
      output = lines.pop().slice(-65536);
      lines.forEach(readLine);
    });
    child.stderr.on('data', data => {
      const combined = stderr + data.toString();
      const detected = diagnosticReason(null, combined);
      // The final stderr window may contain only the follow-up format error.
      if (detected === 'SESSION_EXPIRED' || (detected === 'LOGIN_REQUIRED' && !authReason)) authReason = detected;
      if (detected !== 'NONE') reason = detected;
      stderr = combined.slice(-4000);
    });
    child.once('close', exitCode => {
      signal.removeEventListener('abort', abort);
      readLine(output + decoder.end());
      resolve({ exitCode, startError, stderr, reason: authReason || reason, results: [...results] });
    });
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}

function stagedIdentity(stage, file) {
  try { return stage.inspect(file); }
  catch { return null; }
}

async function verifyArtifacts(request, stage, outputs, control, probe) {
  const directory = stage.directory;
  const files = [];
  if (request.subtitleMode !== 'only-subtitle') {
    const file = outputs[0];
    const identity = outputs.length === 1 && stagedIdentity(stage, file);
    if (!identity) throw Object.assign(new Error(), { code: 'DOWNLOAD_OUTPUT_INVALID' });
    const audio = request.audioOnly || request.format === 'bestaudio';
    const info = await probe(file, control.signal);
    control.signal.throwIfAborted();
    const exactHeight = /\[height=(\d+)\]/.exec(request.format);
    if (!info.success || !info.hasAudio || (!audio && !info.hasVideo) || (exactHeight && Number(exactHeight[1]) !== info.height)) {
      throw Object.assign(new Error(), { code: 'DOWNLOAD_OUTPUT_INVALID' });
    }
    files.push({ path: file, identity, kind: audio ? 'audio' : 'video', height: audio ? undefined : info.height });
  }
  if (request.subtitleMode !== 'none') {
    for (const name of fs.readdirSync(directory)) {
      const file = path.join(directory, name);
      if (!SUBTITLE_EXTENSIONS.has(path.extname(name).slice(1).toLowerCase())) continue;
      const identity = stagedIdentity(stage, file);
      if (identity) files.push({ path: file, identity, kind: 'subtitle' });
    }
  }
  if (!files.length) throw Object.assign(new Error(), { code: 'SUBTITLE_UNAVAILABLE' });
  const media = files.find(file => file.kind !== 'subtitle');
  control.signal.throwIfAborted();
  let published;
  try {
    published = stage.publish(files.map(file => file.path), {
      groupBase: media && path.parse(media.path).name,
      identities: files.map(file => file.identity),
    });
  } catch (error) {
    throw Object.assign(new Error('无法安全保存下载成品', { cause: error }), { code: 'OUTPUT_WRITE_FAILED' });
  }
  return {
    success: true,
    artifacts: files.map(({ kind, height }, index) => ({ path: published[index], kind, height, format: path.extname(published[index]).slice(1).toUpperCase() })),
    ...(request.subtitleMode !== 'none' && !files.some(file => file.kind === 'subtitle') ? { notice: '视频或音频已保存，站点未提供所选字幕。' } : {}),
  };
}

function createDownloadRunner({ ytdlp, tools, spawn, createOutputStage, probe, license, getConfig, getCookies, onResult, onStart, onCleanupError }) {
  return async (request, control) => {
    const config = getConfig();
    const { signal, taskId } = control;
    let context, stage, exitCode = null;
    function report(result, reason = 'NONE') {
      const message = REASON_MESSAGES[reason];
      if (message && !result.success) [result.error, result.action] = message;
      if (reason !== 'NONE') result.reason = reason;
      onResult(taskId, result, reason, exitCode);
      return result;
    }

    try {
      const invalid = ytdlp.validate(request.url, config, tools);
      if (invalid) return report(invalid);
      if (config.licenseServer?.enabled && config.licenseServer.url) await license.refreshOnline(config.licenseServer);
      signal.throwIfAborted();
      const initialAllowance = license.canDownload();
      if (!initialAllowance.allowed) return report({ success: false, error: initialAllowance.reason, licenseBlocked: true, code: 'LICENSE_BLOCKED' });
      context = ytdlp.createContext();
      const cookies = await ytdlp.prepareCookies(context, request.url, config, async url => {
        const text = await getCookies(url);
        signal.throwIfAborted();
        return text;
      });
      signal.throwIfAborted();
      const allowed = license.canDownload();
      if (!allowed.allowed) return report({ success: false, error: allowed.reason, licenseBlocked: true, code: 'LICENSE_BLOCKED' });
      try { stage = createOutputStage(request.downloadDir); }
      catch (error) { return report(ytdlp.failure('OUTPUT_WRITE_FAILED'), diagnosticReason(error)); }
      const args = buildArgs(request, config, stage.directory, ytdlp.commonArgs(config, tools, cookies));
      if (license.getLevel() === license.LEVELS.FREE) license.incrementDailyCount();
      onStart(taskId);
      const processResult = await runProcess(spawn, tools.ytDlp, args, { cwd: stage.directory, env: context.env, windowsHide: true }, control);
      exitCode = processResult.exitCode;
      signal.throwIfAborted();
      if (exitCode !== 0 || processResult.startError) {
        const { startError, stderr } = processResult;
        const reason = processResult.reason === 'NONE' ? diagnosticReason(startError, stderr) : processResult.reason;
        const formatSelected = Boolean(request.format) && request.format !== 'best' && request.format !== formats.AUTO_SELECTOR;
        return report(ytdlp.classifyError(startError, stderr, config, { formatSelected, reason }), reason);
      }
      control.status('checking');
      return report(await verifyArtifacts(request, stage, processResult.results, control, probe));
    } catch (error) {
      if (signal.aborted) throw error;
      const outputCode = ['DOWNLOAD_OUTPUT_INVALID', 'SUBTITLE_UNAVAILABLE', 'OUTPUT_WRITE_FAILED'].includes(error.code);
      const reason = diagnosticReason(error.cause || error);
      const result = outputCode ? ytdlp.failure(error.code)
        : ['FILE_PERMISSION', 'DISK_FULL'].includes(reason) ? ytdlp.failure('OUTPUT_WRITE_FAILED') : ytdlp.classifyError(error, '', config);
      return report(result, reason);
    } finally {
      try { stage?.cleanup(); } catch { onCleanupError(); }
      try { context?.cleanup(); } catch { onCleanupError(); }
    }
  };
}

module.exports = { createDownloadRunner, prepareRequest, buildArgs };
