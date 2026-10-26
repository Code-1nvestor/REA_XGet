(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.XGetFormats = factory();
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const AUTO_SELECTOR = 'bestvideo*+bestaudio/best[acodec!=none][vcodec!=none]';

  function validHeight(height) {
    return Number.isSafeInteger(height) && height > 0 && height <= 16384;
  }

  function selectorForHeight(height) {
    if (!validHeight(height)) {
      throw new RangeError('Video height must be a positive integer no greater than 16384.');
    }
    // A combined stream is acceptable only at the requested height and with
    // both tracks. yt-dlp's bare `best` may accept video-only when no audio
    // exists, so explicit codec filters also prevent a silent mute download.
    return 'bestvideo[height=' + height + ']+bestaudio/best[height=' + height + '][acodec!=none][vcodec!=none]';
  }

  function labelForHeight(height) {
    const names = { 4320: '8K', 2160: '4K', 1440: '2K', 1080: '高清', 720: '高清', 480: '标清', 360: '标清' };
    return names[height] ? names[height] + '（' + height + 'p）' : height + 'p';
  }

  function optionsForInfo(info) {
    const heights = new Set();
    const formats = info && Array.isArray(info.formats) ? info.formats : [];
    for (const format of formats) {
      if (!format || format.vcodec === 'none' || format.has_drm === true || format.ext === 'mhtml') continue;
      if (validHeight(format.height)) heights.add(format.height);
    }

    const options = Array.from(heights).sort((a, b) => b - a).map(height => ({
      value: selectorForHeight(height),
      label: labelForHeight(height),
    }));
    options.push({ value: AUTO_SELECTOR, label: '自动（最高画质）' });
    options.push({ value: 'bestaudio', label: '仅音频' });
    return options;
  }

  function normalizeSelector(format, audioOnly = false) {
    if (audioOnly) return 'bestaudio/best';
    if (format === undefined || format === null || format === '' || format === 'best') return AUTO_SELECTOR;
    if (typeof format !== 'string') throw new TypeError('Format selector must be a string.');
    const legacy = /^best\[height<=([0-9]+)\]$/.exec(format);
    return legacy ? selectorForHeight(Number(legacy[1])) : format;
  }

  return { AUTO_SELECTOR, selectorForHeight, optionsForInfo, normalizeSelector };
}));
