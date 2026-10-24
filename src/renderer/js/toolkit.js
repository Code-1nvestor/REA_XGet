/**
 * XGet Clone - 工具包页逻辑
 * 工具入口聚合页：已完成功能跳转到对应标签页，未完成功能标记"开发中"
 */
(function () {
  'use strict';

  const container = document.getElementById('tk-container');
  if (!container) return;

  // 工具定义
  const tools = [
    {
      id: 'downloader',
      icon: '📥',
      color: '#1890ff',
      title: '视频下载',
      desc: '解析视频链接，选择清晰度下载',
      available: true,
      action: () => switchTab('downloader'),
    },
    {
      id: 'converter',
      icon: '🎬',
      color: '#722ed1',
      title: '视频转换',
      desc: '转换已下载的视频格式（MP4/MKV/AVI/MOV/MP3）',
      available: true,
      action: () => switchTab('converter'),
    },
    {
      id: 'browser',
      icon: '🌐',
      color: '#13c2c2',
      title: '简易浏览器',
      desc: '内嵌浏览器 + 网页视频嗅探',
      available: true,
      action: () => switchTab('browser'),
    },
    {
      id: 'cookies',
      icon: '🍪',
      color: '#fa8c16',
      title: 'GetCookies 插件',
      desc: '读取浏览器 Cookie 辅助下载（需登录的网站）',
      available: true,
      action: openSettings,
    },
    {
      id: 'rename',
      icon: '✏️',
      color: '#52c41a',
      title: '批量修改文件名',
      desc: '批量添加/移除/替换目录下的文件名',
      available: true,
      action: () => openTool('rename'),
    },
    {
      id: 'clean',
      icon: '🧹',
      color: '#eb2f96',
      title: '清理垃圾',
      desc: '清理临时文件/回收站/XGet 缓存',
      available: true,
      action: () => openTool('clean'),
    },
    {
      id: 'diagnosis',
      icon: '🔧',
      color: '#fa541c',
      title: '问题诊断',
      desc: '诊断组件/目录/代理/Cookie 状态',
      available: true,
      action: () => openTool('diagnosis'),
    },
    {
      id: 'logs',
      icon: '📋',
      color: '#2f54eb',
      title: '显示日志',
      desc: '即时查看软件运行日志信息',
      available: true,
      action: () => openTool('logs'),
    },
  ];

  function switchTab(page) {
    const tab = document.querySelector(`.nav-tab[data-page="${page}"]`);
    if (tab) tab.click();
  }

  function openSettings() {
    const btn = document.getElementById('btn-settings');
    if (btn) btn.click();
  }

  function openTool(toolId) {
    if (typeof window.openTool === 'function') {
      window.openTool(toolId);
    }
  }

  function render() {
    container.innerHTML = '';
    tools.forEach((tool) => {
      const card = document.createElement('div');
      card.className = 'tk-card' + (tool.available ? ' available' : ' disabled');

      card.innerHTML = `
        <span class="tk-badge">${tool.available ? '可用' : '开发中'}</span>
        <div class="tk-icon" style="background:${tool.color}22;color:${tool.color};">${tool.icon}</div>
        <div class="tk-title">${tool.title}</div>
        <div class="tk-desc">${tool.desc}</div>
      `;

      if (tool.available) {
        card.addEventListener('click', tool.action);
      }
      container.appendChild(card);
    });
  }

  render();
})();
