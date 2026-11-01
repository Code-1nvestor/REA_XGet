'use strict';
const { Menu } = require('electron');

// Native edit roles preserve focus, selection, undo history and normal shortcuts.
// No clipboard contents are read by application code or sent through IPC here.
function attachEditMenu(window, pageURL) {
  const contents = window.webContents;
  contents.on('context-menu', (_event, params) => {
    if (!params.isEditable || params.frame !== contents.mainFrame || params.pageURL !== pageURL) return;
    const flags = params.editFlags;
    const item = (role, label, flag, accelerator) => ({
      role, label, enabled: !!flags[flag], accelerator, registerAccelerator: false,
    });
    Menu.buildFromTemplate([
      item('undo', '撤销', 'canUndo', 'CmdOrCtrl+Z'),
      item('redo', '重做', 'canRedo', 'CmdOrCtrl+Y'),
      { type: 'separator' },
      item('cut', '剪切', 'canCut', 'CmdOrCtrl+X'),
      item('copy', '复制', 'canCopy', 'CmdOrCtrl+C'),
      item('paste', '粘贴', 'canPaste', 'CmdOrCtrl+V'),
      item('delete', '删除', 'canDelete', 'Delete'),
      { type: 'separator' },
      item('selectAll', '全选', 'canSelectAll', 'CmdOrCtrl+A'),
    ]).popup({ window, frame: params.frame });
  });
}

module.exports = { attachEditMenu };
