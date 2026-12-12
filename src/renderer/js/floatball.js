'use strict';

const ball = document.getElementById('ball');
const countEl = document.getElementById('fb-count');

// 显示主界面
ball.addEventListener('click', () => window.api.floatball.showMain());
document.getElementById('fb-main').addEventListener('click', () => window.api.floatball.showMain());

// 暂停所有下载
document.getElementById('fb-pause').addEventListener('click', async () => {
  await window.api.floatball.pauseAll();
});

// 退出：直接关闭悬浮球（不影响主程序）
document.getElementById('fb-quit').addEventListener('click', () => {
  window.api.floatball.toggle();
});

// 监听下载状态，更新计数
function updateCount() {
  window.api.download.getActiveCount().then(({ active }) => {
    countEl.textContent = String(active);
  });
}

window.api.download.onCount((data) => {
  countEl.textContent = String(data.active || 0);
});

// 初始 + 定期刷新
updateCount();
setInterval(updateCount, 2000);
