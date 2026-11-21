// Uses the actual renderer and its Electron guest inside the isolated UI test profile.
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { webContents } = require('electron');

module.exports = async function checkBrowserLayout(win) {
  const host = code => win.webContents.executeJavaScript(code);
  const selectTab = name => host(`document.querySelector('[data-page="${name}"]').click()`);
  const clickMedia = () => host("document.querySelector('#bw-toggle-media').click()");
  async function waitFor(read, matches, label) {
    let actual;
    for (let i = 0; i < 100; i++) {
      actual = await read();
      if (matches(actual)) return actual;
      await delay(30);
    }
    assert.fail(`${label}: ${JSON.stringify(actual)}`);
  }

  const bounds = () => host(`(() => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect();
    const view = rect('#bw-webview'), bar = rect('.browser-toolbar');
    const panel = rect('#bw-media-panel');
    return { width: innerWidth, height: innerHeight, viewHeight: view.height, viewWidth: view.width,
      top: view.top, bottom: view.bottom, toolbarBottom: bar.bottom, panelWidth: panel.width,
      panelBottom: panel.bottom };
  })()`);

  win.setSize(1200, 800);
  win.showInactive();
  await selectTab('browser');
  const guestId = await waitFor(() => host(`(() => {
    try { return document.querySelector('#bw-webview').getWebContentsId(); } catch { return null; }
  })()`), Boolean, 'Browser guest must attach');
  const guest = webContents.fromId(guestId);
  const inPage = code => guest.executeJavaScript(code);

  async function checkViewport(label) {
    const box = await waitFor(bounds, b => Math.abs(b.bottom - b.height) <= 1 &&
      Math.abs(b.top - b.toolbarBottom) <= 1 && b.viewHeight > 0, label);
    await waitFor(
      () => inPage('[innerWidth, innerHeight]'),
      ([width, height]) => Math.abs(width - box.viewWidth) <= 1 && Math.abs(height - box.viewHeight) <= 1,
      'Guest viewport must match its visible rectangle',
    );
    assert.ok(Math.abs(box.viewWidth + box.panelWidth - box.width) <= 1);
    console.log(`PASS layout ${label}: page ${Math.round(box.viewWidth)} x ${Math.round(box.viewHeight)}, client height ${box.height}`);
    return box;
  }

  const normal = await checkViewport('normal');
  assert.equal(await inPage(`Array.from(document.querySelectorAll('a.site')).every(link =>
    link.getBoundingClientRect().bottom <= innerHeight) && !!document.querySelector('a.site')`), true);
  win.maximize();
  await waitFor(bounds, b => win.isMaximized() && (b.width !== normal.width || b.height !== normal.height), 'Maximize');
  await checkViewport('maximized');
  win.unmaximize();
  await waitFor(bounds, b => !win.isMaximized() && b.width === normal.width && b.height === normal.height, 'Restore');
  await checkViewport('restored');
  win.setSize(900, 600);
  await waitFor(bounds, b => b.width < normal.width && b.height < normal.height, 'Resize to minimum');
  const small = await checkViewport('minimum');
  await clickMedia();
  const opened = await checkViewport('media panel open');
  assert.ok(opened.panelWidth > 0 && opened.viewWidth < small.viewWidth);
  assert.equal(opened.viewHeight, small.viewHeight);
  assert.equal(opened.panelBottom, opened.bottom);

  // A long local page exercises the guest's own scrollbar without visiting an external site.
  assert.equal(await inPage(`(() => {
    document.body.style.minHeight = '3000px';
    scrollTo(0, document.documentElement.scrollHeight);
    return scrollY > 0 && Math.abs(scrollY + innerHeight - document.documentElement.scrollHeight) <= 1;
  })()`), true);
  async function checkScrollable(scroller, content = scroller) {
    const scrollsInside = await host(`(() => {
      const scrollArea = document.querySelector('${scroller}');
      const probe = document.createElement('div');
      probe.style.height = '2300px';
      document.querySelector('${content}').append(probe);
      scrollArea.scrollTop = scrollArea.scrollHeight;
      const ok = scrollArea.scrollTop > 0 && Math.abs(scrollArea.scrollTop + scrollArea.clientHeight - scrollArea.scrollHeight) <= 1
        && window.scrollY === 0 && Math.abs(scrollArea.getBoundingClientRect().bottom - innerHeight) <= 1;
      probe.remove();
      return ok;
    })()`);
    assert.ok(scrollsInside, `${scroller} must scroll inside the main window`);
  }
  const pageOffset = await inPage('scrollY');
  await checkScrollable('#bw-media-list');
  assert.equal(await inPage('scrollY'), pageOffset, 'Media list scrolling must leave the guest in place');
  assert.equal((await bounds()).toolbarBottom, small.toolbarBottom);
  await clickMedia();
  assert.equal((await checkViewport('media panel closed')).viewWidth, small.viewWidth);
  for (const [page, scroller, content] of [
    ['downloader', '#dl-list'],
    ['converter', '#conv-list'],
    ['toolkit', '#page-toolkit', '#tk-container'],
  ]) {
    await selectTab(page);
    await checkScrollable(scroller, content);
  }
  await selectTab('browser');
  const returned = await checkViewport('after switching tabs');
  assert.equal(returned.top, small.top);
  assert.equal(returned.viewHeight, small.viewHeight);
  assert.ok(await inPage('scrollY > 0'), 'Switching tabs must keep the page and its scroll position');
  await selectTab('downloader');
  win.hide();
};
