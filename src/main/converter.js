/**
 * XGet Clone - 视频转换模块（主进程）
 * 基于 FFmpeg 实现格式转换、字幕嵌入、批量处理
 */
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const { createOutputStage } = require('./safe-output');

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
function probeFile(ffprobePath, filePath, options = {}) {
  const { signal } = options;
  return new Promise((resolve) => {
    const args = [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      filePath,
    ];
    let stdout = '';
    let stderr = '';
    let proc;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = () => {
      try { proc?.kill('SIGKILL'); } catch (error) { /* best effort */ }
    };
    if (signal?.aborted) {
      finish({ success: false, code: 'CANCELLED', error: '用户已停止' });
      return;
    }
    try {
      proc = childProcess.spawn(ffprobePath, args, { windowsHide: true });
    } catch (error) {
      finish({ success: false, error: error.message || 'ffprobe 启动失败' });
      return;
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.once('error', (error) => finish({ success: false, error: error.message || 'ffprobe 启动失败' }));
    proc.on('close', (code) => {
      if (settled) return;
      if (signal?.aborted) {
        finish({ success: false, code: 'CANCELLED', error: '用户已停止' });
        return;
      }
      if (code !== 0) {
        finish({ success: false, error: stderr || 'ffprobe 执行失败' });
        return;
      }
      try {
        const info = JSON.parse(stdout);
        const streams = info.streams || [];
        const videoStream = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
        finish({
          success: true,
          formats: (info.format?.format_name || '').split(','),
          duration: parseFloat(info.format?.duration || 0),
          size: parseInt(info.format?.size || 0, 10),
          bitrate: parseInt(info.format?.bit_rate || 0, 10),
          width: videoStream?.width || 0,
          height: videoStream?.height || 0,
          videoCodec: videoStream?.codec_name || '',
          hasVideo: !!videoStream,
          hasAudio: streams.some((s) => s.codec_type === 'audio'),
          hasSubtitle: streams.some((s) => s.codec_type === 'subtitle'),
        });
      } catch (e) {
        finish({ success: false, error: '解析 ffprobe 输出失败: ' + e.message });
      }
    });
  });
}

/**
 * 转义字幕路径供 ffmpeg filter 使用
 */
function escapeSubtitlePath(p) {
  let s = p.replace(/\\/g, '/');
  s = s.replace(/:/g, '\\:');
  s = s.replace(/'/g, "\\'");
  return s;
}

/**
 * 构建 ffmpeg 参数
 */
function buildArgs({ input, output, format, subtitle, subtitleMode, hwaccel }) {
  const preset = FORMAT_PRESETS[format];
  if (!preset) throw new Error('不支持的输出格式: ' + format);

  const args = ['-n'];

  // 硬件加速解码（可选）
  if (hwaccel === 'auto') {
    args.push('-hwaccel', 'auto');
  }

  args.push('-i', input);

  // 字幕输入（软字幕需要作为独立输入流）
  const useSoftSub = subtitle && subtitleMode === 'soft' && preset.supportsSoftSubtitle;
  if (subtitle && useSoftSub) {
    args.push('-i', subtitle);
  }

  // 视频/音频编码参数
  if (format === 'mp3') {
    args.push(...preset.videoArgs); // -vn
  } else {
    args.push(...preset.videoArgs);
  }
  args.push(...preset.audioArgs);

  // 字幕处理
  if (subtitle && subtitleMode === 'burn' && format !== 'mp3') {
    // 硬字幕：把字幕烧进画面
    const subFilter = `subtitles='${escapeSubtitlePath(subtitle)}'`;
    args.push('-vf', subFilter);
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

function runEncoder(ffmpegPath, args, { signal, taskId, duration, onProgress }) {
  return new Promise((resolve, reject) => {
    const proc = childProcess.spawn(ffmpegPath, args, { windowsHide: true });
    let stderr = '';
    let processError;
    const stop = () => {
      try { proc.kill('SIGKILL'); } catch { /* 等待 close，再清理临时文件。 */ }
    };
    proc.once('error', (error) => { processError = error; });
    proc.once('close', (code) => {
      signal.removeEventListener('abort', stop);
      if (processError) return reject(processError);
      if (code === 0) return resolve();
      const lines = stderr.trim().split('\n').filter(Boolean);
      reject(new Error(lines.slice(-3).join(' | ') || `ffmpeg 退出码 ${code}`));
    });
    proc.stdout.on('data', (data) => {
      const timeMatch = data.toString().match(/out_time_ms=(\d+)/);
      if (timeMatch && duration > 0 && !signal.aborted) {
        const seconds = Number(timeMatch[1]) / 1000000;
        // 通过成品校验并保存后，界面才显示 100%。
        const percent = Math.min(99, (seconds / duration) * 100);
        onProgress?.({ taskId, percent, seconds, duration });
      }
    });
    proc.stderr.on('data', (data) => { stderr = (stderr + data.toString()).slice(-8000); });
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
  });
}

function verifyConversion(source, output, { format, subtitle, subtitleMode }) {
  if (!output.success) throw new Error(output.error || '无法读取转换结果');
  if (!Number.isFinite(output.duration) || output.duration <= 0 || !(output.size > 0)) {
    throw new Error('文件为空或时长无效');
  }
  const container = format === 'mkv' ? 'matroska' : format;
  if (!output.formats.includes(container)) throw new Error('文件格式与所选格式不符');
  if (format !== 'mp3' && (!output.hasVideo || !output.width || !output.height)) {
    throw new Error('缺少有效视频轨道');
  }
  if ((format === 'mp3' || source.hasAudio) && !output.hasAudio) throw new Error('缺少音频轨道');
  if (subtitle && subtitleMode === 'soft' && FORMAT_PRESETS[format].supportsSoftSubtitle && !output.hasSubtitle) {
    throw new Error('缺少软字幕轨道');
  }
}

/**
 * 独立临时目录内转换和校验，最后一步才分配正式文件名。
 */
async function convertFile(ffmpegPath, ffprobePath, job, onProgress) {
  const { input, outputDir, format, subtitle, signal: callerSignal } = job;
  if (!fs.existsSync(input)) return { success: false, error: '源文件不存在: ' + input };
  if (!Object.hasOwn(FORMAT_PRESETS, format)) return { success: false, error: '不支持的格式: ' + format };

  const taskId = `conv_${++taskCounter}`;
  const controller = new AbortController();
  const { signal } = controller;
  convertTasks.set(taskId, controller);
  const abortFromCaller = () => controller.abort();
  if (callerSignal?.aborted) abortFromCaller();
  else callerSignal?.addEventListener('abort', abortFromCaller, { once: true });

  let stage;
  let phase = '读取源文件';
  try {
    signal.throwIfAborted();
    const source = await probeFile(ffprobePath, input, { signal });
    signal.throwIfAborted();
    if (!source.success) throw new Error(source.error);

    phase = '准备临时输出';
    stage = createOutputStage(outputDir || path.dirname(input));
    const stageOutput = stage.stagePathFor(`${path.parse(input).name}.${FORMAT_PRESETS[format].ext}`);
    const args = buildArgs({ ...job, output: stageOutput });
    phase = '转换';
    await runEncoder(ffmpegPath, args, { signal, taskId, duration: source.duration, onProgress });
    signal.throwIfAborted();

    phase = '校验转换结果';
    const identity = stage.inspect(stageOutput);
    const outputInfo = await probeFile(ffprobePath, stageOutput, { signal });
    signal.throwIfAborted();
    verifyConversion(source, outputInfo, job);

    phase = '保存转换结果';
    const [output] = stage.publish([stageOutput], {
      protectedPaths: [input, subtitle].filter(Boolean),
      identities: [identity],
    });
    return { success: true, output, taskId };
  } catch (error) {
    if (signal.aborted) return { success: false, code: 'CANCELLED', error: '用户已停止', taskId };
    return { success: false, error: phase + '失败：' + error.message, taskId };
  } finally {
    callerSignal?.removeEventListener('abort', abortFromCaller);
    convertTasks.delete(taskId);
    try { stage?.cleanup(); } catch { /* 目录身份已变化时，不清理未知文件。 */ }
  }
}

function cancelTask(taskId) {
  const controller = convertTasks.get(taskId);
  if (!controller) return false;
  controller.abort();
  return true;
}

function cancelAll() {
  for (const controller of convertTasks.values()) controller.abort();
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
