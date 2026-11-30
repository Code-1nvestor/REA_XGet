'use strict';

const { execFile } = require('child_process');
const ytdlp = require('./ytdlp');

const LIMIT = 200;
const TEMPLATE = '{"index":%(playlist_index|null)j,"title":%(title|null)j,"page":%(webpage_url|null)j,"url":%(url|null)j,"id":%(id|null)j,"extractor":%(ie_key|null)j}';

function entryUrl(entry, source) {
  if (entry.extractor === 'Youtube' && typeof entry.id === 'string' && /^[\w-]{11}$/.test(entry.id)) {
    return `https://www.youtube.com/watch?v=${entry.id}`;
  }
  for (const value of [entry.page, entry.url]) {
    try {
      const url = new URL(value);
      if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && url.href !== source) return url.href;
    } catch { /* A flat playlist entry may lack its own address. */ }
  }
  return null;
}

async function previewPlaylist(url, config, tools, dependencies = {}) {
  const invalid = ytdlp.validate(url, config, tools, dependencies.exists);
  if (invalid) return invalid;
  const offset = dependencies.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > Number.MAX_SAFE_INTEGER - LIMIT - 1) {
    return { success: false, error: '播放列表位置无效。' };
  }
  const end = offset + LIMIT;
  let context;
  try {
    context = (dependencies.createContext || ytdlp.createContext)();
    const cookieFile = ytdlp.usesExtension(config) ? await ytdlp.prepareCookies(context, url, config, async originalUrl => {
      const cookies = await dependencies.cookieProvider(originalUrl);
      dependencies.signal?.throwIfAborted();
      return cookies;
    }) : undefined;
    dependencies.signal?.throwIfAborted();
    const args = [...ytdlp.commonArgs(config, tools, cookieFile), '--flat-playlist', '--skip-download', '--yes-playlist',
      '--playlist-items', `${offset + 1}:${end + 1}`, '--ignore-errors', '--print', TEMPLATE, '--socket-timeout', '20', '--', url];
    const { error, stdout, stderr } = await new Promise(resolve => {
      (dependencies.execFile || execFile)(tools.ytDlp, args, {
        maxBuffer: 1024 * 1024, timeout: 60000, windowsHide: true, encoding: 'utf8', env: context.env, signal: dependencies.signal,
      }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
    });
    if (error && (!Number.isInteger(error.code) || !stdout)) return ytdlp.classifyError(error, stderr, config);
    const source = new URL(url).href;
    const items = [];
    let omitted = 0;
    let truncated = false;
    for (const line of stdout.trim().split(/\r?\n/).filter(Boolean)) {
      let entry;
      try { entry = JSON.parse(line); } catch { omitted++; continue; }
      if (!Number.isSafeInteger(entry?.index) || entry.index <= offset) continue;
      if (entry.index > end) { truncated = true; continue; }
      const itemUrl = entryUrl(entry, source);
      if (!itemUrl || itemUrl === source) { omitted++; continue; }
      items.push({ url: itemUrl, title: typeof entry.title === 'string' ? entry.title.slice(0, 400) : '', playlistPosition: entry.index });
    }
    if (items.length || truncated) return { success: true, items, omitted, truncated, ...(truncated ? { nextOffset: end } : {}) };
    if (stderr && /\bERROR\b/i.test(stderr)) return ytdlp.classifyError(null, stderr, config);
    return { success: false, code: 'PLAYLIST_UNAVAILABLE', error: '没有找到可单独下载的播放列表条目', action: '请检查链接是否指向可访问的播放列表。' };
  } catch (error) {
    return ytdlp.classifyError(error, '', config);
  } finally {
    try { context?.cleanup(); } catch { console.warn('[yt-dlp] TEMP_CLEANUP_FAILED'); }
  }
}

module.exports = { previewPlaylist };
