/**
 * 字幕烧录（burn-in）测试
 */
const path = require('path');
const fs = require('fs');
const converter = require('../src/main/converter');

const ROOT = path.join(__dirname, '..');
const FFMPEG = path.join(ROOT, 'resources', 'ffmpeg', 'ffmpeg.exe');
const FFPROBE = path.join(ROOT, 'resources', 'ffmpeg', 'ffprobe.exe');
const TMP = path.join(ROOT, '.tmp_test');

(async () => {
  const src = path.join(TMP, 'sample.mkv');
  if (!fs.existsSync(src)) {
    console.error('请先运行 test_converter.js 生成样本');
    process.exit(1);
  }

  const srt = path.join(TMP, 'sample.srt');
  fs.writeFileSync(srt, `1
00:00:00,300 --> 00:00:02,500
XGet Clone 字幕烧录测试

2
00:00:02,500 --> 00:00:03,000
第二行字幕
`, 'utf-8');

  const r = await converter.convertFile(FFMPEG, FFPROBE, {
    input: src,
    outputDir: path.join(TMP, 'burn'),
    format: 'mp4',
    subtitle: srt,
    subtitleMode: 'burn',
    hwaccel: 'none',
  }, (p) => process.stdout.write(`   进度 ${p.percent.toFixed(0)}%\r`));

  console.log('');
  if (r.success) {
    const stat = fs.statSync(r.output);
    console.log('烧录成功:', r.output, stat.size, 'bytes');
    process.exit(0);
  } else {
    console.error('烧录失败:', r.error);
    process.exit(1);
  }
})();
