/**
 * UI 冒烟测试：加载真实主进程（含 IPC 注册），检查页面元素与 preload API
 * 运行 npm run test:ui，使用隔离配置
 */
const { app, BrowserWindow } = require('electron');
const path = require('path');

const profile = process.env.XGET_TEST_PROFILE;
if (!profile) throw new Error('Use npm run test:ui to isolate the test profile');
app.setPath('userData', profile);
app.setPath('downloads', profile);
// A headless Linux runner may lack an OS keyring. Record the warning instead
// of opening a modal dialog, without replacing the application's storage code.
if (process.platform === 'linux') {
  require('electron').dialog.showErrorBox = title => console.log('ISOLATED_DIALOG', title);
}

// 加载真实主进程：注册全部 IPC handler、创建窗口
require('../main.js');

app.whenReady().then(async () => {
  // 等待 main.js 创建窗口并加载页面
  await new Promise((r) => setTimeout(r, 2500));

  const win = BrowserWindow.getAllWindows()[0];
  if (!win) {
    console.log('❌ 未找到主窗口');
    app.exit(1);
    return;
  }

  const errors = [];
  win.webContents.on('console-message', ({ level, message }) => {
    // 3 = error，只收集真正的错误
    if (level === 'error') errors.push(message);
  });

  // 等待脚本执行完毕
  await new Promise((r) => setTimeout(r, 800));

  const checks = await win.webContents.executeJavaScript(`(async () => {
    const q = (s) => document.querySelector(s);
    const api = window.api || {};
    let cfg = null;
    try { cfg = await api.config.get(); } catch (e) { cfg = 'ERR:' + e.message; }
    let media = null;
    try { media = await api.browser.getMedia(); } catch (e) { media = 'ERR:' + e.message; }
    return {
      navTabs: document.querySelectorAll('.nav-tab').length,
      pages: {
        downloader: !!q('#page-downloader'),
        browser: !!q('#page-browser'),
        converter: !!q('#page-converter'),
        toolkit: !!q('#page-toolkit'),
      },
      webview: q('#bw-webview')?.getURL() === new URL('newtab.html', location.href).href,
      tasks: Array.isArray(await api.download.list()) && Array.isArray(await api.converter.list()),
      converterUI: {
        addFiles: !!q('#conv-add-files'),
        format: !!q('#conv-format'),
        subMode: !!q('#conv-sub-mode'),
        startAll: !!q('#conv-start-all'),
        stopAll: !!q('#conv-stop-all'),
      },
      browserUI: {
        url: !!q('#bw-url'),
        mediaPanel: !!q('#bw-media-panel'),
        downloadPage: !!q('#bw-download-page'),
      },
      apiFns: {
        converterStart: typeof api.converter?.start,
        converterAddFiles: typeof api.converter?.addFiles,
        converterOnProgress: typeof api.converter?.onProgress,
        browserOnMedia: typeof api.browser?.onMediaDetected,
        browserGetMedia: typeof api.browser?.getMedia,
        downloadStart: typeof api.download?.start,
        cookiesExtract: typeof api.cookies?.extract,
      },
      oneClickUI: {
        button: !!q('#btn-oneclick'),
        batchButton: !!q('#btn-batch'),
        modal: !!q('#oneclick-modal'),
        batchModal: !!q('#batch-modal'),
      },
      toolkit: {
        container: !!q('#tk-container'),
        cards: document.querySelectorAll('.tk-card').length,
        available: document.querySelectorAll('.tk-card.available').length,
      },
      toolsUI: {
        renameModal: !!q('#rename-modal'),
        cleanModal: !!q('#clean-modal'),
        diagModal: !!q('#diag-modal'),
        logModal: !!q('#log-modal'),
        floatballBtn: !!q('#btn-floatball'),
        openTool: typeof window.openTool,
      },
      toolsApi: {
        renamePreview: typeof api.tools?.renamePreview,
        cleanScan: typeof api.tools?.cleanScan,
        diagnoseRun: typeof api.tools?.diagnoseRun,
        logGet: typeof api.tools?.logGet,
        floatballToggle: typeof api.floatball?.toggle,
      },
      licenseUI: {
        level: !!q('#lic-level'),
        machine: !!q('#lic-machine'),
        input: !!q('#lic-input'),
        activateBtn: !!q('#lic-activate'),
        serverEnabled: !!q('#lic-server-enabled'),
        serverUrl: !!q('#lic-server-url'),
        serverKey: !!q('#lic-server-key'),
      },
      licenseApi: {
        get: typeof api.license?.get,
        activate: typeof api.license?.activate,
        refreshOnline: typeof api.license?.refreshOnline,
      },
      downloaderHelpers: {
        xgetStartDownload: typeof window.xgetStartDownload,
        xgetOneClickDownload: typeof window.xgetOneClickDownload,
      },
      configOk: cfg && typeof cfg === 'object' && !!cfg.downloadDir,
      mediaOk: Array.isArray(media),
      xgetAnalyzeUrl: typeof window.xgetAnalyzeUrl,
    };
  })()`);

  console.log('=== UI 冒烟测试结果 ===');
  console.log(JSON.stringify(checks, null, 2));
  if (errors.length) {
    console.log('--- 渲染进程错误 ---');
    errors.forEach((e) => console.log(' !', e));
  }

  let ok =
    checks.navTabs === 4 &&
    checks.webview && checks.tasks &&
    checks.converterUI.startAll &&
    checks.browserUI.mediaPanel &&
    checks.apiFns.converterStart === 'function' &&
    checks.apiFns.browserOnMedia === 'function' &&
    checks.apiFns.downloadStart === 'function' &&
    checks.apiFns.cookiesExtract === 'function' &&
    checks.xgetAnalyzeUrl === 'function' &&
    checks.oneClickUI.button &&
    checks.oneClickUI.batchButton &&
    checks.oneClickUI.modal &&
    checks.oneClickUI.batchModal &&
    checks.toolkit.cards >= 4 &&
    checks.toolkit.available >= 8 &&
    checks.toolsUI.renameModal &&
    checks.toolsUI.cleanModal &&
    checks.toolsUI.diagModal &&
    checks.toolsUI.logModal &&
    checks.toolsUI.floatballBtn &&
    checks.toolsUI.openTool === 'function' &&
    checks.toolsApi.renamePreview === 'function' &&
    checks.toolsApi.cleanScan === 'function' &&
    checks.toolsApi.diagnoseRun === 'function' &&
    checks.toolsApi.logGet === 'function' &&
    checks.toolsApi.floatballToggle === 'function' &&
    checks.licenseUI.level &&
    checks.licenseUI.machine &&
    checks.licenseUI.input &&
    checks.licenseUI.activateBtn &&
    checks.licenseUI.serverEnabled &&
    checks.licenseUI.serverUrl &&
    checks.licenseUI.serverKey &&
    checks.licenseApi.get === 'function' &&
    checks.licenseApi.activate === 'function' &&
    checks.licenseApi.refreshOnline === 'function' &&
    checks.downloaderHelpers.xgetStartDownload === 'function' &&
    checks.downloaderHelpers.xgetOneClickDownload === 'function' &&
    checks.configOk === true &&
    checks.mediaOk === true &&
    errors.length === 0;



  // ===== 悬浮球窗口验证 =====
  try {
    const before = BrowserWindow.getAllWindows().length;
    const fbResult = await win.webContents.executeJavaScript(`window.api.floatball.toggle()`);
    await new Promise((r) => setTimeout(r, 1200));
    const after = BrowserWindow.getAllWindows().length;
    console.log(`悬浮球: 切换前 ${before} 窗口, 切换后 ${after} 窗口, toggle返回 ${fbResult}`);
    ok &&= fbResult && after > before;
    if (after > before) {
      const ball = BrowserWindow.getAllWindows().find(w => w !== win);
      ok &&= await ball.webContents.executeJavaScript(`(async () => {
        return window.api.config === undefined && window.api.tools === undefined &&
          typeof (await window.api.download.getActiveCount()).active === 'number';
      })()`);
      // Keep the float ball alive while closing and reopening the main window.
      win.destroy();
      await ball.webContents.executeJavaScript(`window.api.floatball.showMain()`);
      const restored = BrowserWindow.getAllWindows().find(w => w !== ball);
      if (restored?.webContents.isLoading()) await new Promise(r => restored.webContents.once('did-finish-load', r));
      ok &&= !!restored && await restored.webContents.executeJavaScript('window.api.download.list().then(Array.isArray)');
      await restored.webContents.executeJavaScript(`window.api.floatball.toggle()`);
      await new Promise((r) => setTimeout(r, 600));
    }
  } catch (e) {
    ok = false;
    console.log('悬浮球验证异常:', e.message);
  }

  console.log('\n结论:', ok ? '通过 ✅' : '失败 ❌');
  setTimeout(() => app.exit(ok ? 0 : 1), 300);
}).catch(error => {
  console.error(error.message);
  app.exit(1);
});
