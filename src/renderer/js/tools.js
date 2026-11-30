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
  const rnState = { dir: null, preview: null };

  $('#rn-choose').addEventListener('click', async () => {
    const dir = await window.api.tools.renameChooseDir();
    if (dir) {
      rnState.dir = dir;
      $('#rn-dir').value = dir;
      rnState.preview = null;
      $('#rn-apply').disabled = true;
      $('#rn-list').innerHTML = '<div style="color:var(--text-muted);padding:12px;text-align:center;">点击「预览」查看改名结果</div>';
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
  });
  $('#rn-replace').style.display = 'none';

  $('#rn-preview').addEventListener('click', async () => {
    if (!rnState.dir) { showToast('请先选择目录', 'error'); return; }
    const result = await window.api.tools.renamePreview(rnState.dir, currentOp());
    if (!result.success) { showToast('预览失败: ' + result.error, 'error'); return; }

    rnState.preview = result.files;
    const changed = result.files.filter((f) => f.changed);
    const invalid = changed.filter((f) => f.error);
    $('#rn-count').textContent = `共 ${result.files.length} 个文件，${changed.length} 个将被改名${invalid.length ? `，${invalid.length} 个存在冲突或无效` : ''}`;
    $('#rn-apply').disabled = changed.length === 0 || invalid.length > 0;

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
    if (!rnState.dir || !rnState.preview) return;
    if (!confirm('确定执行重命名？此操作不可逆！')) return;

    const result = await window.api.tools.renameApply(rnState.dir, currentOp(), rnState.preview);
    if (result.success) {
      let msg = `已重命名 ${result.renamed} 个文件`;
      if (result.errors && result.errors.length) {
        msg += `，${result.errors.length} 个失败`;
        const errors = result.errors.map((error) => `<div style="color:var(--danger);padding:2px 0;">${escapeHtml(error)}</div>`).join('');
        $('#rn-list').insertAdjacentHTML('beforeend', `<div style="margin-top:8px;border-top:1px solid var(--border);padding-top:6px;">${errors}</div>`);
        rnState.preview = null;
        $('#rn-apply').disabled = true;
      }
      showToast(msg, result.errors && result.errors.length ? 'error' : 'success');
      if (!result.errors || result.errors.length === 0) $('#rn-preview').click(); // 重新预览
    } else {
      showToast('重命名失败: ' + result.error, 'error');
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
