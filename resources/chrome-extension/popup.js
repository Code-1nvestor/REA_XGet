'use strict';
const status = document.getElementById('status');
function show(result) {
  status.textContent = result.authorized && result.connected
    ? `软件已确认授权并连接（窗口编号：${result.instanceId}），可返回 XGet 解析和下载。`
    : result.needsReauth ? (result.error || '登录状态需要重新确认。请在 YouTube 登录并确认能播放，再点击重新授权。')
    : result.reconnecting && result.authorizationGranted ? '连接暂时中断，正在自动恢复。请保持 XGet 打开；无需重新安装助手。'
    : result.error || (result.authorizationGranted ? '已保存授权，正在等待软件连接。请保持 XGet 打开，也可点击下方重新连接。' : '尚未授权连接。首次使用请在 XGet 设置中安装本机助手，然后点击授权。');
}
document.getElementById('login').addEventListener('click', () => chrome.tabs.create({ url: 'https://www.youtube.com/' }));
document.getElementById('authorize').addEventListener('click', async () => {
  try {
    const granted = await chrome.permissions.request({ origins: ['https://*.youtube.com/*'] });
    if (!granted) { status.textContent = '你未允许访问 YouTube，登录状态不会被读取。'; return; }
    status.textContent = '正在连接…';
    show(await chrome.runtime.sendMessage({ type: 'authorize' }));
  } catch { status.textContent = '暂时无法连接，请确认 XGet 已打开后重试。'; }
});
document.getElementById('revoke').addEventListener('click', async () => show(await chrome.runtime.sendMessage({ type: 'revoke' })));
chrome.runtime.sendMessage({ type: 'status' }).then(show).catch(() => { status.textContent = '扩展未就绪，请重新打开扩展。'; });
