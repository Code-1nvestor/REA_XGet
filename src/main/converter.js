/**
 * XGet Clone - 视频转换模块（主进程）
 * 基于 FFmpeg 实现格式转换、字幕嵌入、批量处理
 */
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { launch, childEnv } = require('./process-control');
const { publishFile } = require('./file-safety');

// 转换任务表
const convertTasks = new Map();
let taskCounter = 0;

/**
 * 各输出格式的编码参数
 * subtitleMode: 'none' | 'soft' | 'burn'
 */
const FORMAT_PRESETS = {
  mp4: {
    ext: 'mp4',
    supportsSoftSubtitle: true,
    videoArgs: ['-c:v', 'libx264', '-preset', 'medium', '-crf', '23', '-pix_fmt', 'yuv420p'],
    audioArgs: ['-c:a', 'aac', '-b:a', '192k'],
    extraArgs: ['-movflags', '+faststart'],
    softSubArgs: ['-c:s', 'mov_text'],
  },
  mkv: {
    ext: 'mkv',
    supportsSoftSubtitle: true,
    videoArgs: ['-c:v', 'libx264', '-preset', 'medium', '-crf', '23', '-pix_fmt', 'yuv420p'],
    audioArgs: ['-c:a', 'aac', '-b:a', '192k'],
    extraArgs: [],
    softSubArgs: ['-c:s', 'srt'],
  },
  mov: {
    ext: 'mov',
    supportsSoftSubtitle: true,
    videoArgs: ['-c:v', 'libx264', '-preset', 'medium', '-crf', '23', '-pix_fmt', 'yuv420p'],
    audioArgs: ['-c:a', 'aac', '-b:a', '192k'],
    extraArgs: [],
    softSubArgs: ['-c:s', 'mov_text'],
  },
  avi: {
    ext: 'avi',
    supportsSoftSubtitle: false,
    videoArgs: ['-c:v', 'mpeg4', '-qscale:v', '5'],
    audioArgs: ['-c:a', 'libmp3lame', '-b:a', '192k'],
    extraArgs: [],
    softSubArgs: [],
  },
  mp3: {
    ext: 'mp3',
    supportsSoftSubtitle: false,
    videoArgs: ['-vn'],
    audioArgs: ['-c:a', 'libmp3lame', '-q:a', '2'],
    extraArgs: [],
    softSubArgs: [],
  },
};

/**
 * 用 ffprobe 读取媒体信息
 */
function probeFile(ffprobePath, filePath, { signal, timeout = 30000 } = {}) {
  return new Promise((resolve) => {
    const args = ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-protocol_whitelist', 'file,pipe', '-i', filePath];
    execFile(ffprobePath, args, { windowsHide: true, env: childEnv(), timeout, signal, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      if (error) {
        const reason = signal?.aborted ? '任务已停止' : error.killed ? 'ffprobe 超时' : 'ffprobe 启动或探测失败';
        return resolve({ success: false, error: reason });
      }
      try {
        const info = JSON.parse(stdout);
        const streams = info.streams || [];
        const video = streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
        resolve({
          success: true,
          duration: Number(info.format?.duration) || 0,
          size: Number(info.format?.size) || 0,
          bitrate: Number(info.format?.bit_rate) || 0,
          width: video?.width || 0,
          height: video?.height || 0,
          videoCodec: video?.codec_name || '',
          audioCodec: streams.find(s => s.codec_type === 'audio')?.codec_name || '',
          hasVideo: !!video,
          hasAudio: streams.some(s => s.codec_type === 'audio'),
        });
      } catch {
        resolve({ success: false, error: '解析 ffprobe 输出失败' });
      }
    });
  }).catch(() => ({ success: false, error: 'ffprobe 无法启动' }));
}

/**
 * 构建 ffmpeg 参数
 */
function buildArgs({ input, output, format, subtitle, subtitleMode, hwaccel }) {
  const preset = FORMAT_PRESETS[format];
  if (!preset) throw new Error('不支持的输出格式: ' + format);

  const args = ['-nostdin', '-n'];

  // 硬件加速解码（可选）
  if (hwaccel === 'auto') {
    args.push('-hwaccel', 'auto');
  }

  args.push('-protocol_whitelist', 'file,pipe', '-i', path.resolve(input));

  // 字幕输入（软字幕需要作为独立输入流）
  const useSoftSub = subtitle && subtitleMode === 'soft' && preset.supportsSoftSubtitle;
  if (subtitle && useSoftSub) {
    args.push('-protocol_whitelist', 'file,pipe', '-i', path.resolve(subtitle));
  }

  // 视频/音频编码参数
  args.push(...preset.videoArgs);
  args.push(...preset.audioArgs);

  // 字幕处理
  if (subtitle && subtitleMode === 'burn' && format !== 'mp3') {
    // 硬字幕：把字幕烧进画面
    args.push('-vf', 'subtitles=' + subtitle);
  } else if (useSoftSub) {
    // 软字幕：作为独立字幕轨
    args.push(...preset.softSubArgs);
    args.push('-map', '0:v:0', '-map', '0:a?', '-map', '1:s:0');
    args.push('-disposition:s:0', 'default');
  }

  // 额外参数
  args.push(...preset.extraArgs);

  // 进度输出到 stdout
  args.push('-progress', 'pipe:1', '-nostats');

  args.push(output);
  return args;
}

/**
 * 执行单个转换任务
 * @returns {Promise<{success:boolean, output?:string, error?:string}>}
 */
async function convertFile(ffmpegPath, ffprobePath, job, onProgress, signal) {
  const { input, outputDir, format } = job;
  const taskId = job.jobId || `conv_${++taskCounter}`;
  if (convertTasks.has(taskId)) return { success: false, error: '任务正在运行' };
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const task = { cancel };
  convertTasks.set(taskId, task);
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  let workDir, output, localSubtitle;
  try {
    if (!fs.existsSync(input)) throw new Error('源文件不存在');
    if (!Object.hasOwn(FORMAT_PRESETS, format)) throw new Error('不支持的格式');
    const probe = await probeFile(ffprobePath, input, { signal: controller.signal });
    controller.signal.throwIfAborted();
    if (!probe.success) throw new Error(probe.error);

    const targetDir = path.resolve(outputDir || path.dirname(input));
    fs.mkdirSync(targetDir, { recursive: true });
    const basename = path.parse(input).name;
    const destination = path.join(targetDir, `${basename}.${format}`);
    workDir = fs.mkdtempSync(path.join(targetDir, '.xget-convert-'));
    output = path.join(workDir, 'result.' + format);
    let subtitle = job.subtitle;
    if (subtitle && job.subtitleMode === 'burn' && format !== 'mp3') {
      // Never interpolate a user-supplied path into the FFmpeg filter language.
      const ext = path.extname(subtitle).toLowerCase();
      if (!['.srt', '.ssa', '.ass', '.vtt', '.sub'].includes(ext)) throw new Error('字幕格式不支持');
      const copy = path.join(workDir, 'captions' + ext);
      await fs.promises.copyFile(subtitle, copy, fs.constants.COPYFILE_EXCL);
      localSubtitle = copy;
      controller.signal.throwIfAborted();
      subtitle = path.basename(copy);
    }
    const args = buildArgs({ ...job, output, subtitle });
    await new Promise((resolve, reject) => {
      const worker = launch(spawn, ffmpegPath, args, {
        cwd: workDir, env: childEnv(), signal: controller.signal, timeout: 15 * 60 * 1000,
      });
      const { proc } = worker;
      proc.stdout.on('data', data => {
        worker.refresh();
        const match = data.toString().match(/out_time_ms=(\d+)/);
        if (!match || probe.duration <= 0 || controller.signal.aborted) return;
        const seconds = Number(match[1]) / 1000000;
        const percent = Math.min(99, seconds / probe.duration * 100);
        onProgress?.({ taskId, percent, seconds, duration: probe.duration });
      });
      proc.stderr.on('data', () => worker.refresh());
      proc.once('error', reject);
      proc.once('close', code => {
        if (worker.reason === 'TIMEOUT') return reject(new Error('FFmpeg 长时间无响应'));
        if (code === 0) resolve();
        else reject(new Error('FFmpeg 转换失败，请检查源文件、字幕、输出格式及磁盘空间'));
      });
    });
    controller.signal.throwIfAborted();
    const result = await probeFile(ffprobePath, output, { signal: controller.signal });
    controller.signal.throwIfAborted();
    if (!result.success || !Number.isFinite(result.duration) || result.duration <= 0 ||
        (format === 'mp3' ? result.audioCodec !== 'mp3' : probe.hasVideo && !result.hasVideo) ||
        (probe.hasAudio && !result.hasAudio)) throw new Error('转换成品校验失败');
    const file = await publishFile(output, destination);
    return { success: true, output: file, taskId };
  } catch (error) {
    return { success: false, error: controller.signal.aborted ? '任务已停止' : error.message, taskId };
  } finally {
    signal?.removeEventListener('abort', cancel);
    convertTasks.delete(taskId);
    // Never recursively delete an output directory or any unrelated files.
    if (localSubtitle) {
      try { fs.unlinkSync(localSubtitle); } catch { console.warn('临时字幕未能清理'); }
    }
    if (output) {
      try { fs.unlinkSync(output); } catch (e) { if (e.code !== 'ENOENT') console.warn('临时文件未能清理'); }
    }
    if (workDir) {
      try { fs.rmdirSync(workDir); } catch { console.warn('转换临时目录未能清理'); }
    }
  }
}

function cancelTask(taskId) {
  const task = convertTasks.get(taskId);
  task?.cancel();
  return !!task;
}

function cancelAll() {
  for (const task of convertTasks.values()) task.cancel();
}

/**
 * 扫描目录下的视频文件
 */
function scanVideoFiles(dir) {
  const VIDEO_EXTS = ['.mp4', '.mkv', '.avi', '.mov', '.flv', '.wmv', '.webm', '.m4v', '.ts', '.mpg', '.mpeg', '.3gp'];
  const result = [];
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && VIDEO_EXTS.includes(path.extname(entry.name).toLowerCase())) {
        const stat = fs.statSync(full);
        result.push({ path: full, name: entry.name, size: stat.size });
      }
    }
  } catch (e) {
    console.error('扫描目录失败:', e.message);
  }
  return result;
}

module.exports = {
  FORMAT_PRESETS,
  probeFile,
  convertFile,
  cancelTask,
  cancelAll,
  scanVideoFiles,
};
