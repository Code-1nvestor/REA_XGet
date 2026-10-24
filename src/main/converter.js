/**
 * XGet Clone - 视频转换模块（主进程）
 * 基于 FFmpeg 实现格式转换、字幕嵌入、批量处理
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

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
function probeFile(ffprobePath, filePath) {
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
    const proc = spawn(ffprobePath, args);
    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('close', (code) => {
      if (code !== 0) {
        resolve({ success: false, error: stderr || 'ffprobe 执行失败' });
        return;
      }
      try {
        const info = JSON.parse(stdout);
        const videoStream = (info.streams || []).find((s) => s.codec_type === 'video');
        resolve({
          success: true,
          duration: parseFloat(info.format?.duration || 0),
          size: parseInt(info.format?.size || 0, 10),
          bitrate: parseInt(info.format?.bit_rate || 0, 10),
          width: videoStream?.width || 0,
          height: videoStream?.height || 0,
          videoCodec: videoStream?.codec_name || '',
          hasVideo: !!videoStream,
          hasAudio: (info.streams || []).some((s) => s.codec_type === 'audio'),
        });
      } catch (e) {
        resolve({ success: false, error: '解析 ffprobe 输出失败: ' + e.message });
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

  const args = ['-y'];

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

/**
 * 执行单个转换任务
 * @returns {Promise<{success:boolean, output?:string, error?:string}>}
 */
function convertFile(ffmpegPath, ffprobePath, job, onProgress) {
  return new Promise(async (resolve) => {
    const { input, outputDir, format, subtitle, subtitleMode, hwaccel } = job;

    if (!fs.existsSync(input)) {
      resolve({ success: false, error: '源文件不存在: ' + input });
      return;
    }

    const preset = FORMAT_PRESETS[format];
    if (!preset) {
      resolve({ success: false, error: '不支持的格式: ' + format });
      return;
    }

    // 输出路径：同目录或指定目录，同名换扩展名
    const baseName = path.basename(input, path.extname(input));
    const targetDir = outputDir || path.dirname(input);
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }
    const output = path.join(targetDir, `${baseName}.${preset.ext}`);

    // 读取时长用于进度计算
    const probe = await probeFile(ffprobePath, input);
    const duration = probe.success ? probe.duration : 0;

    let args;
    try {
      args = buildArgs({ input, output, format, subtitle, subtitleMode, hwaccel });
    } catch (e) {
      resolve({ success: false, error: e.message });
      return;
    }

    const taskId = `conv_${++taskCounter}`;
    const proc = spawn(ffmpegPath, args);
    convertTasks.set(taskId, { proc, output });

    let stderrBuf = '';

    proc.stdout.on('data', (data) => {
      // -progress pipe:1 输出 key=value 行
      const text = data.toString();
      const timeMatch = text.match(/out_time_ms=(\d+)/);
      if (timeMatch && duration > 0) {
        const seconds = parseInt(timeMatch[1], 10) / 1000000;
        const percent = Math.min(100, (seconds / duration) * 100);
        if (onProgress) onProgress({ taskId, percent, seconds, duration });
      }
    });

    proc.stderr.on('data', (data) => {
      stderrBuf += data.toString();
      if (stderrBuf.length > 8000) stderrBuf = stderrBuf.slice(-4000);
    });

    proc.on('close', (code) => {
      convertTasks.delete(taskId);
      if (code === 0 && fs.existsSync(output)) {
        resolve({ success: true, output, taskId });
      } else {
        // 提取 ffmpeg 最后几行错误信息
        const lines = stderrBuf.trim().split('\n').filter(Boolean);
        const errMsg = lines.slice(-3).join(' | ') || `ffmpeg 退出码 ${code}`;
        resolve({ success: false, error: errMsg, taskId });
      }
    });

    proc.on('error', (err) => {
      convertTasks.delete(taskId);
      resolve({ success: false, error: err.message });
    });
  });
}

/**
 * 取消任务
 */
function cancelTask(taskId) {
  const task = convertTasks.get(taskId);
  if (task && task.proc) {
    task.proc.kill('SIGKILL');
    convertTasks.delete(taskId);
    return true;
  }
  return false;
}

/**
 * 取消全部任务
 */
function cancelAll() {
  for (const [id, task] of convertTasks.entries()) {
    try { task.proc.kill('SIGKILL'); } catch (e) { /* ignore */ }
    convertTasks.delete(id);
  }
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
