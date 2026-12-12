// A job has its own staging directory. Only yt-dlp's final paths may become media outputs.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { launch } = require('./process-control');
const { StringDecoder } = require('node:string_decoder');
const { probeFile } = require('./converter');
const { publishFile } = require('./file-safety');
const ytdlp = require('./ytdlp');
const formats = require('../shared/format-selection');

const MARKER = 'XGET_FILE:';
const DOWNLOAD_IDLE = 5 * 60 * 1000;
const POSTPROCESS_IDLE = 60 * 60 * 1000;
const SUBTITLE = /\.(?:vtt|srt|ass|ssa|ttml|srv[123]|json3|lrc|sbv)$/i;
const MEDIA = /\.(?:mp4|m4[av]|mkv|webm|mov|avi|ts|mpeg|mpg|flv|3gp|wmv|asf|mp3|aac|opus|ogg|oga|ogv|flac|wav|mka|weba|alac|wma)$/i;

function selector(options) {
  return options.subtitleMode === 'only-subtitle' ? 'best' : formats.normalizeSelector(options.format, options.audioOnly);
}

function checkDownload(options, config, tools, exists = fs.existsSync) {
  const invalid = ytdlp.validate(options.url, config, tools, exists);
  if (invalid) return invalid;
  let format;
  try { format = selector(options); } catch { return ytdlp.failure('FORMAT_UNAVAILABLE'); }
  if (options.subtitleMode === 'only-subtitle') return;
  if ((options.audioOnly || options.embedThumbnail || format.includes('+')) && !exists(tools.ffmpeg)) {
    return ytdlp.failure('FFMPEG_MISSING');
  }
  if (!tools.ffprobe || !exists(tools.ffprobe)) return ytdlp.failure('FFPROBE_MISSING');
}

function buildArgs(options, config, tools) {
  const { url, audioOnly, subtitleMode = 'none', subtitleLang = 'zh', playlistIndex } = options;
  const format = selector(options);
  const subOnly = subtitleMode === 'only-subtitle';
  const quality = !subOnly && (audioOnly || format === 'bestaudio') ? 'audio' : '%(height)sp';
  const filename = (playlistIndex ? '%(playlist_index)s.' : '') + '%(title).120s [%(id)s] [' + quality + '].%(ext)s';
  const args = [
    ...ytdlp.commonArgs(config, tools),
    '--part', '--continue', '--no-overwrites', '--windows-filenames',
    '--socket-timeout', '30', '--retries', '3', '--fragment-retries', '3', '--abort-on-unavailable-fragments',
    '--print', 'after_move:' + MARKER + '%(filepath)j', '--no-simulate', '--no-quiet', '--newline', '--progress',
    playlistIndex ? '--yes-playlist' : '--no-playlist', '-o', filename, '-f', format,
  ];
  if (format.includes('+')) args.push('--merge-output-format', config.preferMp4 ? 'mp4/mkv' : 'mkv');
  if (subOnly) args.push('--skip-download');
  else {
    if (audioOnly) args.push('-x', '--audio-format', 'mp3', '--audio-quality', '0');
    if (options.embedThumbnail) args.push('--embed-thumbnail');
  }
  if (subtitleMode !== 'none') {
    args.push(subtitleMode === 'auto' ? '--write-auto-subs' : '--write-subs');
    args.push('--sub-langs', subtitleLang === 'all' ? 'all' : subtitleLang + '.*');
  }
  if (config.speedLimit && config.speedLimit !== 'unlimited') args.push('--limit-rate', config.speedLimit);
  args.push('--', url);
  return args;
}

const WORKER_MARKER = '.xget-active';

function stageDirectory({ taskId, options, attempt }) {
  if (!/^[a-f0-9-]{36}$/.test(taskId)) throw new Error('Invalid task ID');
  const base = path.join(fs.realpathSync(options.downloadDir), '.xget-download-' + taskId);
  // A killed host cannot prove its old child has stopped. Never write into a
  // directory with a live or stale marker. Regular pauses clear it on close.
  for (let n = 0; n < 100; n++) {
    const dir = n ? base + '-' + n : base;
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST' || !(attempt > 1) || !fs.lstatSync(dir).isDirectory()) throw error;
      const entries = fs.readdirSync(dir);
      if (entries.includes(WORKER_MARKER)) continue;
      for (const name of entries) {
        const stat = fs.lstatSync(path.join(dir, name));
        if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe staging file');
      }
    }
    fs.writeFileSync(path.join(dir, WORKER_MARKER), '', { flag: 'wx', mode: 0o600 });
    return dir;
  }
  throw new Error('No available staging directory');
}

function transfer(job, { stage, report }, config) {
  return new Promise(resolve => {
    const { proc } = job;
    const paths = new Set();
    const decoder = new StringDecoder('utf8');
    let buffer = '', stderr = '', startError, invalid = false;
    let idle = DOWNLOAD_IDLE;
    function readLine(line) {
      if (line.startsWith('[download]')) idle = DOWNLOAD_IDLE;
      // FFmpeg may stay silent for a long time on large files.
      if (/^\[(Merger|ExtractAudio|VideoRemuxer|EmbedThumbnail|Fixup\w*)\]/.test(line)) idle = POSTPROCESS_IDLE;
      if (line.startsWith(MARKER)) {
        try {
          const name = JSON.parse(line.slice(MARKER.length));
          if (typeof name !== 'string' || !name) invalid = true;
          else paths.add(name);
        } catch { invalid = true; }
      } else if (line.includes('[Merger]')) stage('merging');
      else {
        const match = line.match(/\[download\]\s+([\d.]+)%/);
        if (match) report(Number(match[1]));
      }
    }
    proc.once('error', error => { startError = error; });
    proc.stdout.on('data', data => {
      const lines = (buffer + decoder.write(data)).split(/\r?\n/);
      buffer = lines.pop();
      if (buffer.length > 65536) { invalid = true; buffer = ''; }
      lines.forEach(readLine);
      job.refresh(idle);
    });
    proc.stderr.on('data', data => {
      stderr = (stderr + data).slice(-8000);
      job.refresh(idle);
    });
    proc.once('close', code => {
      if (job.reason) return resolve(ytdlp.failure(job.reason === 'TIMEOUT' ? 'DOWNLOAD_TIMEOUT' : job.reason));
      readLine(buffer + decoder.end());
      if (startError || code !== 0) return resolve(ytdlp.classifyError(startError, stderr, config));
      resolve(invalid ? ytdlp.failure('OUTPUT_MISSING') : { success: true, paths });
    });
  });
}

function stagedPath(dir, name, extension) {
  const file = path.resolve(dir, name);
  if (path.dirname(file) !== dir || !extension.test(file) || /[:\\/]/.test(path.basename(file))) return null;
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1 || !stat.size || fs.realpathSync(file) !== file) return null;
  return file;
}

async function verifyOutputs(dir, names, options, ffprobe, signal, probe = probeFile) {
  const files = new Set();
  const format = selector(options);
  const height = Number(/\[height=(\d+)\]/.exec(format)?.[1]);
  if (options.subtitleMode !== 'only-subtitle') {
    if (!names.size) return ytdlp.failure('OUTPUT_MISSING');
    for (const name of names) {
      const file = stagedPath(dir, name, MEDIA);
      if (!file) return ytdlp.failure('OUTPUT_MISSING');
      signal.throwIfAborted();
      const info = await probe(ffprobe, file, { signal });
      signal.throwIfAborted();
      if (!info.success || !Number.isFinite(info.duration) || info.duration <= 0 || !info.hasAudio) {
        return ytdlp.failure('MEDIA_INVALID');
      }
      if (options.audioOnly) {
        if (info.audioCodec !== 'mp3' || info.hasVideo) return ytdlp.failure('MEDIA_INVALID');
      } else if (format !== 'bestaudio') {
        if (!info.hasVideo || !info.width || !info.height) return ytdlp.failure('MEDIA_INVALID');
        if (height && info.height !== height) return ytdlp.failure('HEIGHT_MISMATCH');
      }
      if (!options.playlistIndex && options.duration > 0 &&
          info.duration + Math.max(2, options.duration * 0.02) < options.duration) return ytdlp.failure('MEDIA_INCOMPLETE');
      files.add(file);
    }
  }
  if (options.subtitleMode && options.subtitleMode !== 'none') {
    for (const name of fs.readdirSync(dir)) {
      if (!SUBTITLE.test(name)) continue;
      const file = stagedPath(dir, name, SUBTITLE);
      if (!file) return ytdlp.failure('SUBTITLE_MISSING');
      files.add(file);
    }
  }
  if (!files.size) return ytdlp.failure('SUBTITLE_MISSING');
  return { success: true, files };
}

async function runDownload(task, controls, config, tools, deps = {}) {
  const { options } = task;
  const { signal, stage } = controls;
  const invalid = checkDownload(options, config, tools, deps.exists);
  if (invalid) return invalid;
  let context, dir;
  try {
    signal.throwIfAborted();
    dir = stageDirectory(task);
    context = (deps.createContext || ytdlp.createContext)(config.tempRoot);
    let job;
    try {
      job = launch(deps.spawn || spawn, tools.ytDlp, buildArgs(options, config, tools), {
        cwd: dir, env: context.env, signal, timeout: DOWNLOAD_IDLE,
      });
    } catch (error) { return ytdlp.classifyError(error, '', config); }
    const result = await transfer(job, controls, config);
    signal.throwIfAborted();
    if (!result.success) return result;
    stage('checking');
    const verified = await verifyOutputs(dir, result.paths, options, tools.ffprobe, signal, deps.probe);
    signal.throwIfAborted();
    if (!verified.success) {
      // Keep suspect files separate so --no-overwrites cannot reuse them on retry.
      if (fs.readdirSync(dir).some(name => name !== WORKER_MARKER)) {
        const quarantine = fs.mkdtempSync(path.join(path.dirname(dir), '.xget-download-invalid-'));
        fs.renameSync(dir, path.join(quarantine, 'unverified'));
        dir = path.join(quarantine, 'unverified');
      }
      return verified;
    }
    let output;
    for (const file of verified.files) {
      signal.throwIfAborted();
      const published = await publishFile(file, path.join(path.dirname(dir), path.basename(file)));
      output ||= published;
      fs.unlinkSync(file);
    }
    return { success: true, output };
  } catch (error) {
    if (signal.aborted) return ytdlp.failure('CANCELLED');
    return ytdlp.failure('OUTPUT_FAILED');
  } finally {
    try { context?.cleanup(); } catch { console.warn('TEMP_CLEANUP_FAILED'); }
    if (dir) {
      try { fs.unlinkSync(path.join(dir, WORKER_MARKER)); } catch { /* recovered in a fresh directory */ }
      try { fs.rmdirSync(dir); } catch { /* keep partial files for resume */ }
    }
  }
}

module.exports = { checkDownload, buildArgs, runDownload, verifyOutputs };
