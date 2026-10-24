/**
 * 解析功能端到端测试（真实调用 yt-dlp）
 * 背景：修复 RESOURCES_DIR 路径误判 bug 后，验证 GUI 解析链路真实可用
 */
const { app, BrowserWindow } = require('electron');
const path = require('path');

require('../main.js'); // 加载真实主进程（注册全部 IPC）

app.whenReady().then(async () => {
  await new Promise((r) => setTimeout(r, 2500));
  const win = BrowserWindow.getAllWindows()[0];
  if (!win) {
    console.log('❌ 未找到主窗口');
    app.exit(1);
    return;
  }

  console.log('=== 解析端到端测试（B站真实视频） ===');
  const result = await win.webContents.executeJavaScript(
    `window.api.ytdlp.parse('https://www.bilibili.com/video/BV1GJ411x7h7')`
  );

  if (result.success && result.infos && result.infos.length > 0) {
    const info = result.infos[0];
    console.log('✅ 解析成功');
    console.log('   标题:', info.title);
    console.log('   时长:', Math.round(info.duration || 0), '秒');
    console.log('   可选清晰度数量:', (info.formats || []).length);
    console.log('\n结论: 通过 ✅');
    setTimeout(() => app.exit(0), 300);
  } else {
    console.log('❌ 解析失败:', (result.error || '').slice(0, 300));
    console.log('\n结论: 失败 ❌');
    setTimeout(() => app.exit(1), 300);
  }
});
