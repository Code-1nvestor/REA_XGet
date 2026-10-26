// Opt-in real-network acceptance. Preserves downloaded media in a unique project directory.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
if (!process.argv.includes('--live')) throw new Error('Explicit --live is required; this test downloads a complete video.');
const cookies = process.argv.includes('--chrome-cookies');
if (cookies) {
  const count = spawnSync('powershell.exe', ['-NoProfile', '-Command', '@(Get-Process chrome -ErrorAction SilentlyContinue).Count'], { encoding: 'utf8', windowsHide: true });
  if (count.status !== 0 || count.stdout.trim() !== '0') throw new Error('Chrome must already be fully closed. This test never closes it.');
}
const packageArg = process.argv.find(arg => arg.startsWith('--bundle='));
if (!packageArg) throw new Error('Pass --bundle=<built win-unpacked/resources directory>.');
const bundle = path.resolve(packageArg.slice('--bundle='.length));
if (!fs.existsSync(path.join(bundle, 'app.asar'))) throw new Error('Built app.asar not found');
const base = path.resolve(__dirname, '..', '.tmp_test');
fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(path.join(base, 'quality-1.0.2-'));
const env = { ...process.env, XGET_QUALITY_DIR: dir, XGET_QUALITY_BUNDLE: bundle, XGET_QUALITY_COOKIES: cookies ? 'chrome' : '' };
if (cookies) env.LOCALAPPDATA = path.join(process.env.USERPROFILE, 'AppData', 'Local');
delete env.ELECTRON_RUN_AS_NODE;
console.log('ACCEPTANCE_DIRECTORY ' + dir);
const result = spawnSync(require('electron'), [path.join(__dirname, 'quality_e2e.js'), '--disable-gpu', '--no-sandbox'], {
  env, encoding: 'utf8', timeout: 20 * 60 * 1000, windowsHide: true, maxBuffer: 2 * 1024 * 1024,
});
// Only structured test messages; child output may otherwise contain profile or proxy details.
for (const line of (result.stdout || '').split(/\r?\n/)) if (line.startsWith('QUALITY_')) console.log(line);
console.log('ACCEPTANCE_EXIT ' + result.status);
if (result.error) console.error('ACCEPTANCE_PROCESS_ERROR ' + result.error.code);
process.exitCode = result.status === 0 ? 0 : 1;
