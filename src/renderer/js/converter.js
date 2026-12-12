/**
 * XGet Clone - 视频转换器前端逻辑
 * 文件导入、格式选择、字幕绑定、批量转换队列
 */
(function () {
  'use strict';

  function $(sel) { return document.querySelector(sel); }

  const listEl = $('#conv-list');
  const emptyEl = $('#conv-empty');

  const state = {
    items: [],
    outputDir: '',
    running: false,
    seq: 0,
  };

  // ---------- 工具函数 ----------
  function formatSize(bytes) {
    if (!bytes) return '--';
    if (bytes >= 1024 * 1024 * 1024) return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB';
    if (bytes >= 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
    if (bytes >= 1024) return (bytes / 1024).toFixed(0) + ' KB';
    return bytes + ' B';
  }

  function formatDuration(sec) {
    if (!sec) return '--';
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function statusText(s) {
    return { pending: '待转换', converting: '转换中', completed: '已完成', failed: '失败' }[s] || s;
  }

  function showToast(msg, type) {
    const toast = $('#toast');
    if (!toast) return;
    toast.textContent = msg;
    toast.className = 'show' + (type ? ' ' + type : '');
    setTimeout(() => { toast.className = ''; }, 2500);
  }

  // ---------- 导入 ----------
  async function addPaths(paths) {
    for (const p of paths) {
      const fullPath = typeof p === 'string' ? p : p.path;
      const name = typeof p === 'string' ? fullPath.split(/[\\/]/).pop() : p.name;
      // 去重
      if (state.items.some((it) => it.path === fullPath)) continue;

      const item = {
        id: 'item_' + (++state.seq),
        path: fullPath,
        name,
        size: typeof p === 'object' && p.size ? p.size : 0,
        duration: 0,
        width: 0,
        height: 0,
        status: 'pending',
        progress: 0,
        subtitle: null,
        error: '',
        output: '',
      };
      state.items.push(item);
      render();

      // 异步探测媒体信息
      window.api.converter.probe(fullPath).then((info) => {
        if (info && info.success) {
          item.duration = info.duration;
          item.width = info.width;
          item.height = info.height;
          if (!item.size) item.size = info.size;
          render();
        }
      });
    }
  }

  $('#conv-add-files').addEventListener('click', async () => {
    const files = await window.api.converter.addFiles();
    if (files && files.length) await addPaths(files);
  });

  $('#conv-add-folder').addEventListener('click', async () => {
    const files = await window.api.converter.addFolder();
    if (files && files.length) {
      await addPaths(files);
      showToast(`已导入 ${files.length} 个视频文件`, 'success');
    } else {
      showToast('目录中没有找到视频文件');
    }
  });

  // ---------- 输出目录 ----------
  $('#conv-choose-output').addEventListener('click', async () => {
    const dir = await window.api.config.chooseDir();
    if (dir) {
      state.outputDir = dir;
      $('#conv-output-dir').value = dir;
    }
  });

  $('#conv-clear-output').addEventListener('click', () => {
    state.outputDir = '';
    $('#conv-output-dir').value = '';
  });

  // ---------- 渲染 ----------
  function render() {
    if (state.items.length === 0) {
      listEl.innerHTML = `
        <div class="conv-empty" id="conv-empty">
          <div class="icon">🎬</div>
          <div>还没有待转换的视频</div>
          <div style="font-size:12px;margin-top:8px;">点击「+ 添加视频」选择文件，或「+ 添加目录」批量导入</div>
        </div>`;
      return;
    }

    listEl.innerHTML = '';
    state.items.forEach((item) => listEl.appendChild(createRow(item)));
  }

  function createRow(item) {
    const row = document.createElement('div');
    row.className = 'conv-item';
    row.dataset.id = item.id;

    const metaParts = [];
    if (item.width && item.height) metaParts.push(`${item.width}×${item.height}`);
    if (item.duration) metaParts.push(formatDuration(item.duration));
    metaParts.push(formatSize(item.size));
    if (item.subtitle) metaParts.push('字幕: ' + item.subtitle.split(/[\\/]/).pop());
    if (item.output) metaParts.push('已保存为 ' + item.output.split(/[\\/]/).pop());

    row.innerHTML = `
      <div class="conv-file-icon">${item.status === 'completed' ? '✅' : item.status === 'failed' ? '⚠️' : '🎞'}</div>
      <div class="conv-info">
        <div class="conv-name" title="${escapeHtml(item.path)}">${escapeHtml(item.name)}</div>
        <div class="conv-meta">
          <span>${escapeHtml(metaParts.join(' · '))}</span>
          ${item.error ? `<span style="color:var(--danger);">${escapeHtml(item.error.slice(0, 80))}</span>` : ''}
        </div>
        <div class="conv-progress">
          <div class="conv-progress-fill ${item.status}" style="width:${item.progress}%"></div>
        </div>
      </div>
      <div class="conv-actions">
        <span class="conv-status ${item.status}">${statusText(item.status)}${item.status === 'converting' ? ' ' + item.progress.toFixed(0) + '%' : ''}</span>
        <button class="btn-default btn-small" data-act="subtitle">${item.subtitle ? '换字幕' : '字幕'}</button>
        ${item.status === 'completed' ? '<button class="btn-default btn-small" data-act="open">打开</button>' : ''}
        <button class="btn-danger btn-small" data-act="remove">移除</button>
      </div>
    `;

    row.querySelectorAll('button[data-act]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const act = btn.dataset.act;
        if (act === 'subtitle') {
          const sub = await window.api.converter.chooseSubtitle();
          if (sub) {
            item.subtitle = sub;
            render();
          }
        } else if (act === 'remove') {
          if (item.status === 'converting') {
            showToast('正在转换中，请先停止', 'error');
            return;
          }
          state.items = state.items.filter((it) => it.id !== item.id);
          render();
        } else if (act === 'open') {
          const dir = (item.output || item.path).replace(/[\\/][^\\/]+$/, '');
          await window.api.converter.openOutput(dir);
        }
      });
    });

    return row;
  }

  function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = String(text || '');
    return div.innerHTML;
  }

  // ---------- 转换队列 ----------
  async function convertOne(item) {
    item.status = 'converting';
    item.progress = 0;
    item.error = '';
    render();

    const format = $('#conv-format').value;
    const subtitleMode = $('#conv-sub-mode').value;
    const hwaccel = $('#conv-hwaccel').checked ? 'auto' : 'none';

    const result = await window.api.converter.start({
      jobId: item.id,
      input: item.path,
      outputDir: state.outputDir,
      format,
      subtitle: item.subtitle,
      subtitleMode,
      hwaccel,
    });

    if (result.success) {
      item.status = 'completed';
      item.progress = 100;
      item.output = result.output || '';
    } else {
      item.status = 'failed';
      item.error = result.error || '转换失败';
    }
    render();
    return result.success;
  }

  $('#conv-start-all').addEventListener('click', async () => {
    if (state.running) {
      showToast('已有任务正在转换中');
      return;
    }
    const pending = state.items.filter((it) => it.status !== 'completed');
    if (pending.length === 0) {
      showToast('没有待转换的文件');
      return;
    }

    // 格式与字幕模式校验
    const format = $('#conv-format').value;
    const subtitleMode = $('#conv-sub-mode').value;
    if (format === 'avi' && subtitleMode === 'soft') {
      showToast('AVI 不支持软字幕，将按无字幕处理', 'error');
    }

    state.running = true;
    $('#conv-start-all').disabled = true;

    let ok = 0;
    let fail = 0;
    // 顺序转换，避免 CPU 过载
    for (const item of pending) {
      if (!state.running) break; // 用户点了停止
      const success = await convertOne(item);
      if (success) ok++; else fail++;
    }

    state.running = false;
    $('#conv-start-all').disabled = false;
    showToast(`转换完成：成功 ${ok} 个，失败 ${fail} 个`, fail ? 'error' : 'success');
  });

  $('#conv-stop-all').addEventListener('click', async () => {
    state.running = false;
    await window.api.converter.cancelAll();
    state.items.forEach((it) => {
      if (it.status === 'converting') {
        it.status = 'failed';
        it.error = '用户已停止';
      }
    });
    render();
    showToast('已停止所有转换');
  });

  // ---------- 进度监听 ----------
  window.api.converter.onProgress((data) => {
    const item = state.items.find((it) => it.id === data.jobId);
    if (!item) return;
    item.progress = data.percent || 0;
    // 只更新进度条，避免整表重绘造成闪烁
    const row = listEl.querySelector(`.conv-item[data-id="${item.id}"]`);
    if (row) {
      const fill = row.querySelector('.conv-progress-fill');
      const badge = row.querySelector('.conv-status');
      if (fill) fill.style.width = item.progress + '%';
      if (badge) badge.textContent = `转换中 ${item.progress.toFixed(0)}%`;
    }
  });
})();
