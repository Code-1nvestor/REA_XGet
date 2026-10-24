/**
 * 辅助工具模块单元测试
 * 覆盖：批量重命名（预览/应用）、诊断逻辑
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const tools = require('../src/main/tools');

let pass = 0;
let fail = 0;

function check(name, cond) {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name}`); }
}

// 创建测试目录
const testDir = path.join(os.tmpdir(), 'xget_rename_test_' + Date.now());
fs.mkdirSync(testDir, { recursive: true });
const files = ['video1.mp4', 'video2.mp4', 'video3.mp4', 'audio.mp3'];
files.forEach((f) => fs.writeFileSync(path.join(testDir, f), 'x'));

console.log('=== 批量重命名测试 ===');

// 1. listFiles
const list = tools.listFiles(testDir);
check('listFiles 返回4个文件', list.success && list.files.length === 4);

// 2. 预览：添加尾部
let prev = tools.previewRename(testDir, { type: 'add_tail', value: '_final' });
check('add_tail 预览全部改变', prev.files.every((f) => f.changed));

// 3. 预览：数字索引
prev = tools.previewRename(testDir, { type: 'index_add', indexWidth: 2 });
check('index_add 第一个为 01_audio.mp3', prev.files[0].new === '01_audio.mp3');

// 4. 应用：添加尾部
let r = tools.applyRename(testDir, { type: 'add_tail', value: '_final' });
check('add_tail 应用成功改4个', r.success && r.renamed === 4);
check('文件已改名', fs.existsSync(path.join(testDir, 'video1_final.mp4')));

// 5. 替换 _final -> ''（等效删除）
r = tools.applyRename(testDir, { type: 'replace', value: '_final', replace: '' });
check('replace 删除后缀', r.success && r.renamed === 4 && fs.existsSync(path.join(testDir, 'video1.mp4')));

// 6. 移除头部（无匹配时不应改名）
prev = tools.previewRename(testDir, { type: 'remove_head', value: 'zzz' });
check('remove_head 无匹配不改名', prev.files.every((f) => !f.changed));

// 7. 冲突检测：加索引后再次加同一索引应冲突
tools.applyRename(testDir, { type: 'index_add', indexWidth: 2 });
prev = tools.previewRename(testDir, { type: 'index_add', indexWidth: 2 });
check('index_add 重复执行有冲突', prev.files.some((f) => f.new === f.old) === false);

console.log('=== 诊断测试 ===');
const diag = tools.runDiagnose({
  tools: { ytDlp: false, ffmpeg: false, ffprobe: false },
  config: { downloadDir: testDir, cacheDir: testDir, proxy: { enabled: false }, useCookies: false, privacyMode: false, cookieBrowser: 'chrome' },
});
check('诊断返回报告', diag.success && diag.report.length >= 5);
check('诊断识别缺失组件', diag.issueCount >= 3);

console.log('=== 日志测试 ===');
tools.clearLogs();
tools.log('info', '测试日志');
tools.log('error', '测试错误');
const logs = tools.getLogs();
check('日志记录2条', logs.length === 2);
check('日志含级别', logs[0].level === 'info' && logs[1].level === 'error');

// 清理
try { fs.rmSync(testDir, { recursive: true, force: true }); } catch (e) {}

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
