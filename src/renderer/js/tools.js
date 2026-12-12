/**
 * XGet Clone - 辅助工具前端逻辑
 * 批量重命名 / 系统清理 / 诊断 / 运行日志 / 悬浮球
 */
(function () {
  'use strict';

  function $(sel) { return document.querySelector(sel); }

  function showToast(msg, type) {
    const toast = $('#toast');
    if (!toast) return;
    toast.textContent = msg;
    toast.className = 'show' + (type ? ' ' + type : '');
    setTimeout(() => { toast.className = ''; }, 2500);
  }

  function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = String(text || '');
    return div.innerHTML;
  }

  // ================= 批量重命名 =================
  const rnState = { dir: null, preview: null, revision: 0, applying: false };

  // 输入改变或重新预览时，之前发出去的请求即使晚到，也不能重新启用按钮。
  function resetPreview(message = '请重新预览改名结果') {
    rnState.revision++;
    rnState.preview = null;
    $('#rn-apply').disabled = true;
    $('#rn-count').textContent = '';
    $('#rn-list').textContent = message;
  }

  function showRenameError(message, errors = []) {
    $('#rn-count').textContent = '请核对后重新预览';
    $('#rn-list').innerHTML = [message, ...errors].map((text) =>
      `<div style="color:var(--danger);padding:2px 0;">${escapeHtml(text)}</div>`
    ).join('');
    showToast(message, 'error');
  }

  $('#rn-choose').addEventListener('click', async () => {
    if (rnState.applying) return;
    const dir = await window.api.tools.renameChooseDir();
    if (dir && !rnState.applying) {
      rnState.dir = dir;
      $('#rn-dir').value = dir;
      resetPreview('点击「预览」查看改名结果');
    }
  });

  function currentOp() {
    return {
      type: $('#rn-type').value,
      value: $('#rn-value').value,
      replace: $('#rn-replace').value,
      indexWidth: 2,
    };
  }

  // 根据操作类型显示/隐藏"替换为"输入框
  $('#rn-type').addEventListener('change', () => {
    const type = $('#rn-type').value;
    $('#rn-replace').style.display = (type === 'replace') ? '' : 'none';
    resetPreview();
  });
  $('#rn-value').addEventListener('input', () => resetPreview());
  $('#rn-replace').addEventListener('input', () => resetPreview());
  $('#rn-replace').style.display = 'none';

  $('#rn-preview').addEventListener('click', async () => {
    if (rnState.applying) return;
    if (!rnState.dir) { showToast('请先选择目录', 'error'); return; }
    resetPreview('正在检查文件名…');
    const { dir, revision } = rnState;
    const op = currentOp();
    let result;
    try {
      result = await window.api.tools.renamePreview(dir, op);
    } catch (error) {
      result = { success: false, error: error.message };
    }
    if (revision !== rnState.revision) return;
    if (!result.success) { showRenameError('预览失败，' + result.error); return; }

    const changed = result.files.filter((f) => f.changed);
    const invalid = changed.filter((f) => f.error);
    $('#rn-count').textContent = invalid.length
      ? `${invalid.length} 个文件名冲突或无效，整批无法执行`
      : `共 ${result.files.length} 个文件，${changed.length} 个将被改名`;
    if (changed.length && !invalid.length) {
      rnState.preview = { dir, op, files: result.files, count: changed.length };
      $('#rn-apply').disabled = false;
    }

    if (result.files.length === 0) {
      $('#rn-list').innerHTML = '<div style="color:var(--text-muted);padding:12px;text-align:center;">目录为空</div>';
      return;
    }

    $('#rn-list').innerHTML = result.files.map((f) => {
      const arrow = f.changed ? '→' : '=';
      const color = f.error ? 'var(--danger)' : f.changed ? 'var(--accent)' : 'var(--text-muted)';
      const error = f.error ? `（${escapeHtml(f.error)}）` : '';
      return `<div style="padding:2px 0;border-bottom:1px dashed var(--border);">
        <span style="color:var(--text-muted);">${escapeHtml(f.old)}</span>
        <span style="color:${color};"> ${arrow} ${escapeHtml(f.new)}${error}</span>
      </div>`;
    }).join('');
  });

  $('#rn-apply').addEventListener('click', async () => {
    const preview = rnState.preview;
    if (rnState.applying || !preview) return;
    if (!confirm(`确定按预览重命名 ${preview.count} 个文件？\n${preview.dir}`)) return;

    // 一份确认清单只能提交一次，避免双击或成功后再次添加相同前缀。
    rnState.applying = true;
    rnState.preview = null;
    $('#rn-apply').disabled = true;
    const controls = ['#rn-choose', '#rn-preview', '#rn-type', '#rn-value', '#rn-replace'];
    for (const selector of controls) $(selector).disabled = true;
    $('#rn-count').textContent = '正在执行重命名…';
    try {
      const result = await window.api.tools.renameApply(preview.dir, preview.op, preview.files);
      if (!result.success || result.errors?.length) {
        showRenameError(result.error || '发现冲突，整批未执行', result.errors);
        return;
      }
      const message = `已重命名 ${result.renamed} 个文件`;
      $('#rn-count').textContent = message;
      showToast(message, 'success');
    } catch (error) {
      showRenameError('未能确认执行结果，请先检查目录', [error.message]);
    } finally {
      rnState.applying = false;
      for (const selector of controls) $(selector).disabled = false;
    }
  });

  $('#rn-close').addEventListener('click', () => $('#rename-modal').classList.remove('show'));

  // ================= 系统清理 =================
  async function scanClean() {
    const result = await window.api.tools.cleanScan();
    if (!result.success) { showToast('扫描失败: ' + result.error, 'error'); return; }

    const catsEl = $('#clean-cats');
    catsEl.innerHTML = result.categories.map((c) => `
      <div class="clean-cat">
        <input type="checkbox" id="clean-${c.id}" data-id="${c.id}" />
        <span class="name">${c.label}</span>
        <span class="size">${c.size > 0 ? formatBytes(c.size) : '—'}</span>
      </div>
    `).join('');

    // 勾选变化时启用/禁用按钮
    const updateBtn = () => {
      const checked = catsEl.querySelectorAll('input:checked').length;
      $('#clean-run').disabled = checked === 0;
    };
    catsEl.querySelectorAll('input').forEach((i) => i.addEventListener('change', updateBtn));
    updateBtn();
  }

  function formatBytes(bytes) {
    if (bytes >= 1024 * 1024 * 1024) return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB';
    if (bytes >= 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
    if (bytes >= 1024) return (bytes / 1024).toFixed(0) + ' KB';
    return bytes + ' B';
  }

  $('#clean-scan').addEventListener('click', scanClean);

  $('#clean-run').addEventListener('click', async () => {
    const cats = Array.from($('#clean-cats').querySelectorAll('input:checked')).map((i) => i.dataset.id);
    if (cats.length === 0) return;
    if (!confirm(`确定清理选中的 ${cats.length} 个项目？此操作不可逆！`)) return;

    const result = await window.api.tools.cleanRun(cats);
    if (result.success) {
      $('#clean-result').innerHTML = `已释放 ${formatBytes(result.freed)}<br/>` +
        result.details.map((d) => escapeHtml(d)).join('<br/>');
      scanClean(); // 重新扫描
      showToast('清理完成', 'success');
    } else {
      showToast('清理失败: ' + result.error, 'error');
    }
  });

  $('#clean-close').addEventListener('click', () => $('#clean-modal').classList.remove('show'));

  // ================= 诊断 =================
  async function runDiagnose() {
    $('#diag-list').innerHTML = '<div style="color:var(--text-muted);padding:12px;">正在诊断...</div>';
    const result = await window.api.tools.diagnoseRun();
    if (!result.success) {
      $('#diag-list').innerHTML = '<div style="color:var(--danger);">诊断失败</div>';
      return;
    }
    $('#diag-list').innerHTML = result.report.map((r) => `
      <div class="diag-item">
        <span class="dot">${r.ok ? '✅' : '❌'}</span>
        <span class="name">${escapeHtml(r.name)}</span>
        <span class="detail">${escapeHtml(r.detail)}</span>
      </div>
    `).join('') + `<div style="padding:10px;font-size:12px;color:${result.issueCount ? 'var(--danger)' : 'var(--success)'};">
      ${result.issueCount ? `发现 ${result.issueCount} 个问题` : '所有检查项正常'}
    </div>`;
  }

  $('#diag-close').addEventListener('click', () => $('#diag-modal').classList.remove('show'));
  $('#diag-export').addEventListener('click', async () => {
    const r = await window.api.tools.diagnoseExportLog();
    if (r.success) showToast('日志已导出到桌面', 'success');
    else showToast('导出失败: ' + r.error, 'error');
  });

  // ================= 运行日志 =================
  async function renderLogs() {
    const logs = await window.api.tools.logGet();
    const el = $('#log-list');
    if (!logs || logs.length === 0) {
      el.innerHTML = '<div style="color:var(--text-muted);padding:12px;">暂无日志</div>';
      return;
    }
    el.innerHTML = logs.map((l) => `
      <div class="log-line ${l.level}">[${escapeHtml(l.time)}] ${escapeHtml(l.message)}</div>
    `).join('');
    el.scrollTop = el.scrollHeight;
  }

  $('#log-refresh').addEventListener('click', renderLogs);
  $('#log-clear').addEventListener('click', async () => {
    await window.api.tools.logClear();
    renderLogs();
  });
  $('#log-close').addEventListener('click', () => $('#log-modal').classList.remove('show'));

  // ================= 悬浮球 =================
  $('#btn-floatball').addEventListener('click', async () => {
    await window.api.floatball.toggle();
  });

  // ================= 对外暴露打开各工具弹窗 =================
  window.openTool = function (toolId) {
    if (toolId === 'rename') {
      $('#rename-modal').classList.add('show');
    } else if (toolId === 'clean') {
      $('#clean-modal').classList.add('show');
      scanClean();
    } else if (toolId === 'diagnosis') {
      $('#diag-modal').classList.add('show');
      runDiagnose();
    } else if (toolId === 'logs') {
      $('#log-modal').classList.add('show');
      renderLogs();
    }
  };

  // 各弹窗点击遮罩关闭
  ['#rename-modal', '#clean-modal', '#diag-modal', '#log-modal'].forEach((sel) => {
    $(sel).addEventListener('click', (e) => {
      if (e.target === $(sel)) $(sel).classList.remove('show');
    });
  });
})();
