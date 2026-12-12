/**
 * XGet Clone - 视频转换器前端逻辑
 * 文件导入、格式选择、字幕绑定、批量转换队列
 */
(function () {
  'use strict';

  function $(sel) { return document.querySelector(sel); }

  const listEl = $('#conv-list');
  const api = window.api.converter;

  const state = {
    items: [],
    outputDir: '',
    removed: new Set(),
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
    return {
      pending: '待转换', waiting: '等待中', converting: '转换中', checking: '校验中',
      paused: '已暂停', completed: '已完成', failed: '失败',
    }[s] || s;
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
    const added = [];
    for (const p of paths) {
      const fullPath = typeof p === 'string' ? p : p.path;
      const name = typeof p === 'string' ? fullPath.split(/[\\/]/).pop() : p.name;
      // 去重
      if (state.items.some((it) => it.path === fullPath)) continue;

      const item = {
        id: crypto.randomUUID(),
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
      added.push(item);
    }
    render();
    // 导入文件夹时逐个探测，避免为每个文件同时启动一个 FFprobe。
    for (const item of added) {
      if (!state.items.includes(item) || item.status !== 'pending') continue;
      const info = await api.probe(item.path).catch(() => null);
      if (info?.success) {
        item.duration = info.duration;
        item.width = info.width;
        item.height = info.height;
        if (!item.size) item.size = info.size;
        updateRow(item);
      }
    }
  }

  $('#conv-add-files').addEventListener('click', async () => {
    const files = await window.api.converter.addFiles();
    if (files && files.length) await addPaths(files);
  });

  $('#conv-add-folder').addEventListener('click', async () => {
    const files = await window.api.converter.addFolder();
    if (files && files.length) {
      addPaths(files);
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

    row.innerHTML = `
      <div class="conv-file-icon">${item.status === 'completed' ? '✅' : item.status === 'failed' ? '⚠️' : '🎞'}</div>
      <div class="conv-info">
        <div class="conv-name"></div>
        <div class="conv-meta"><span></span></div>
        <div class="conv-progress"><div class="conv-progress-fill"></div></div>
      </div>
      <div class="conv-actions">
        <span class="conv-status"></span>
        ${!item.taskId && !item.submitting ? `<button class="btn-default btn-small" data-act="subtitle">${item.subtitle ? '换字幕' : '字幕'}</button>` : ''}
        ${item.taskId && ['waiting', 'converting', 'checking'].includes(item.status) ? '<button class="btn-default btn-small" data-act="pause">暂停</button>' : ''}
        ${item.status === 'paused' ? '<button class="btn-success btn-small" data-act="resume">恢复</button>' : ''}
        ${item.status === 'failed' ? '<button class="btn-success btn-small" data-act="retry">重试</button>' : ''}
        ${item.status === 'completed' ? '<button class="btn-default btn-small" data-act="open">打开</button>' : ''}
        <button class="btn-danger btn-small" data-act="remove" ${item.submitting ? 'disabled' : ''}>移除</button>
      </div>
    `;

    const name = row.querySelector('.conv-name');
    name.title = item.path;
    name.textContent = item.name;
    row.querySelector('.conv-meta span').textContent = metaParts.join(' · ');
    if (item.error) {
      const error = document.createElement('span');
      error.style.color = 'var(--danger)';
      error.textContent = item.error.slice(0, 80);
      error.title = item.error;
      row.querySelector('.conv-meta').appendChild(error);
    }
    const badge = row.querySelector('.conv-status');
    badge.classList.add(item.status);
    badge.textContent = statusText(item.status) + (item.status === 'converting' ? ' ' + item.progress.toFixed(0) + '%' : '');
    const fill = row.querySelector('.conv-progress-fill');
    fill.classList.add(item.status);
    fill.style.width = item.progress + '%';

    row.querySelectorAll('button[data-act]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const act = btn.dataset.act;
        btn.disabled = true;
        try {
          if (act === 'subtitle') {
            const sub = await api.chooseSubtitle();
            if (sub && !item.taskId && !item.submitting) {
              item.subtitle = sub;
              updateRow(item);
            }
          } else if (act === 'remove') {
            if (item.taskId && !await api.remove(item.taskId)) return;
            if (item.taskId) state.removed.add(item.taskId);
            state.items = state.items.filter(it => it !== item);
            render();
          } else if (act === 'open') {
            await api.openOutput(item.outputDir || item.path.replace(/[^\\/]+$/, ''));
          } else if (act === 'retry' && !item.taskId) {
            await submit(item);
          } else {
            await api[act](item.taskId);
          }
        } catch {
          showToast('转换操作失败，请重试', 'error');
        } finally { btn.disabled = false; }
      });
    });

    return row;
  }

  function rowFor(item) {
    return listEl.querySelector(`.conv-item[data-id="${CSS.escape(item.id)}"]`);
  }

  function updateRow(item) {
    rowFor(item)?.replaceWith(createRow(item));
  }

  // ---------- 转换队列 ----------
  function applyTask(task) {
    const { taskId, options, revision, status, progress } = task;
    if (state.removed.has(taskId)) return;
    let item = state.items.find(it => it.taskId === taskId || it.id === options.jobId);
    if (item && item.revision >= revision) return;
    if (!item) {
      item = { id: options.jobId, path: options.input, name: options.input.split(/[\\/]/).pop() };
      state.items.push(item);
    }
    Object.assign(item, {
      taskId, revision, status, progress,
      subtitle: options.subtitle, outputDir: options.outputDir,
      output: task.output, error: task.error || '', submitting: false,
    });
    return item;
  }

  async function submit(item) {
    if (item.submitting) return;
    if (item.taskId) {
      if (item.status === 'paused') return api.resume(item.taskId);
      if (item.status === 'failed') return api.retry(item.taskId);
      return;
    }
    item.submitting = true;
    item.status = 'waiting';
    item.error = '';
    updateRow(item);
    const result = await api.start({
      jobId: item.id,
      input: item.path,
      outputDir: state.outputDir,
      format: $('#conv-format').value,
      subtitle: item.subtitle,
      subtitleMode: $('#conv-sub-mode').value,
      hwaccel: $('#conv-hwaccel').checked ? 'auto' : 'none',
    }).catch(() => ({ error: '转换请求未完成' }));
    item.submitting = false;
    if (result.success) applyTask(result.task);
    else if (!item.taskId) {
      item.status = 'failed';
      item.error = result.error || '转换失败';
    }
    updateRow(item);
  }

  $('#conv-start-all').addEventListener('click', async () => {
    const pending = state.items.filter(it => ['pending', 'paused', 'failed'].includes(it.status));
    if (!pending.length) {
      showToast('没有待转换的文件');
      return;
    }
    if ($('#conv-format').value === 'avi' && $('#conv-sub-mode').value === 'soft') {
      showToast('AVI 不支持软字幕，将按无字幕处理', 'error');
    }
    // 立即交给主进程排队；恢复、重试复用首次提交的参数。
    $('#conv-start-all').disabled = true;
    try {
      await Promise.all(pending.map(submit));
    } catch {
      showToast('部分任务提交失败，请重试', 'error');
    } finally { $('#conv-start-all').disabled = false; }
  });

  $('#conv-stop-all').addEventListener('click', async () => {
    try {
      await api.cancelAll();
      showToast('已暂停所有转换');
    } catch {
      showToast('暂停失败，请重试', 'error');
    }
  });

  api.onStatus(task => {
    const item = applyTask(task);
    if (!item) return;
    if (rowFor(item)) updateRow(item);
    else render();
    if (task.status === 'failed') showToast(item.name + ' 转换失败', 'error');
    if (task.status === 'completed') showToast('转换完成：' + item.name, 'success');
  });

  api.list().then(tasks => {
    tasks.forEach(applyTask);
    render();
  }).catch(() => showToast('无法恢复转换列表', 'error'));

  // ---------- 进度监听 ----------
  api.onProgress((data) => {
    const item = state.items.find(it => it.taskId === data.taskId);
    if (!item || item.status !== 'converting') return;
    item.progress = data.percent || 0;
    // 只更新进度条，避免整表重绘造成闪烁
    const row = rowFor(item);
    if (row) {
      const fill = row.querySelector('.conv-progress-fill');
      const badge = row.querySelector('.conv-status');
      if (fill) fill.style.width = item.progress + '%';
      if (badge) badge.textContent = `转换中 ${item.progress.toFixed(0)}%`;
    }
  });
})();
