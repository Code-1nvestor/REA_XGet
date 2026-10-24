/**
 * 转换器模块端到端测试（不依赖 Electron）
 * 1. 用 ffmpeg 生成 3 秒测试视频
 * 2. ffprobe 探测
 * 3. 转换为 MP4
 * 4. 转换为 MP3
 */
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const converter = require('../src/main/converter');

const ROOT = path.join(__dirname, '..');
const FFMPEG = path.join(ROOT, 'resources', 'ffmpeg', 'ffmpeg.exe');
const FFPROBE = path.join(ROOT, 'resources', 'ffmpeg', 'ffprobe.exe');
const TMP = path.join(ROOT, '.tmp_test');

async function main() {
  if (!fs.existsSync(FFMPEG)) {
    console.error('ffmpeg 未找到:', FFMPEG);
    process.exit(1);
  }
  fs.mkdirSync(TMP, { recursive: true });
  const src = path.join(TMP, 'sample.mkv');

  console.log('1) 生成测试视频...');
  const gen = spawnSync(FFMPEG, [
    '-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=25:duration=3',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', src,
  ], { encoding: 'utf-8' });
  if (!fs.existsSync(src)) {
    console.error('生成失败:', gen.stderr?.slice(-500));
    process.exit(1);
  }
  console.log('   生成成功:', fs.statSync(src).size, 'bytes');

  console.log('2) ffprobe 探测...');
  const info = await converter.probeFile(FFPROBE, src);
  console.log('   ', JSON.stringify(info));

  console.log('3) 转换 MP4...');
  const r1 = await converter.convertFile(FFMPEG, FFPROBE, {
    input: src, outputDir: TMP, format: 'mp4', subtitleMode: 'none', hwaccel: 'none',
  }, (p) => process.stdout.write(`   进度 ${p.percent.toFixed(0)}%\r`));
  console.log('\n   ', r1.success ? '成功 -> ' + r1.output : '失败: ' + r1.error);

  console.log('4) 转换 MP3...');
  const r2 = await converter.convertFile(FFMPEG, FFPROBE, {
    input: src, outputDir: TMP, format: 'mp3', subtitleMode: 'none', hwaccel: 'none',
  }, (p) => process.stdout.write(`   进度 ${p.percent.toFixed(0)}%\r`));
  console.log('\n   ', r2.success ? '成功 -> ' + r2.output : '失败: ' + r2.error);

  // 结论
  const ok = r1.success && r2.success && fs.existsSync(r1.output) && fs.existsSync(r2.output);
  console.log('\n=== 测试结果:', ok ? '通过 ✅' : '失败 ❌', '===');
  process.exit(ok ? 0 : 1);
}

main();
