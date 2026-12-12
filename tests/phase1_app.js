// A persistent, development-only profile for Windows recovery checks.
// This entry point and its data are excluded from production packages.
const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const base = path.resolve(__dirname, '../.tmp_test/phase1');
const profile = path.join(base, 'profile');
const downloads = path.join(base, 'downloads');
for (const dir of [profile, downloads]) {
  fs.mkdirSync(dir, { recursive: true });
  if (path.relative(fs.realpathSync(dir), dir)) throw new Error('验收目录不能指向其它位置');
}
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.setPath('downloads', downloads);
console.log('验收主进程 PID', process.pid);
console.log('验收配置和任务目录', path.join(profile, 'XGetClone'));
console.log('默认验收下载目录', path.join(downloads, 'XGetClone'));
require('../main.js');
