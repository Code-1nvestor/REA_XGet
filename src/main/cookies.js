/**
 * XGet Clone - 浏览器 Cookie 检测模块（主进程）
 *
 * 说明：Cookie 的实际读取已交由 yt-dlp 的 `--cookies-from-browser` 处理
 * （yt-dlp 内置了 Chrome/Edge/Firefox 等浏览器的 SQLite 读取 + DPAPI 解密），
 * 本模块仅负责「检测浏览器是否安装」，供设置界面展示可选浏览器。
 * 这样避免了 better-sqlite3 原生模块的编译依赖，打包更简单可靠。
 */
const fs = require('fs');
const path = require('path');

/**
 * 各浏览器 Cookie 数据库路径（用于检测是否安装）
 */
function getBrowserPaths() {
  const localAppData = process.env.LOCALAPPDATA || '';
  const roaming = process.env.APPDATA || '';

  return {
    chrome: {
      cookiePath: path.join(localAppData, 'Google', 'Chrome', 'User Data', 'Default', 'Network', 'Cookies'),
    },
    edge: {
      cookiePath: path.join(localAppData, 'Microsoft', 'Edge', 'User Data', 'Default', 'Network', 'Cookies'),
    },
    brave: {
      cookiePath: path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data', 'Default', 'Network', 'Cookies'),
    },
    opera: {
      cookiePath: path.join(roaming, 'Opera Software', 'Opera Stable', 'Default', 'Network', 'Cookies'),
    },
    vivaldi: {
      cookiePath: path.join(localAppData, 'Vivaldi', 'User Data', 'Default', 'Network', 'Cookies'),
    },
    firefox: {
      profilesPath: path.join(roaming, 'Mozilla', 'Firefox', 'profiles.ini'),
    },
  };
}

/**
 * 检测哪些浏览器已安装
 */
function detectBrowsers() {
  const paths = getBrowserPaths();
  const result = {};
  for (const [name, p] of Object.entries(paths)) {
    if (name === 'firefox') {
      result[name] = fs.existsSync(p.profilesPath);
    } else {
      result[name] = fs.existsSync(p.cookiePath);
    }
  }
  return result;
}

module.exports = {
  getBrowserPaths,
  detectBrowsers,
};
