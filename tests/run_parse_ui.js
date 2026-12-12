// Parent owns the temporary profile and removes it only after Electron has exited.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const base = fs.realpathSync(os.tmpdir());
const profile = fs.mkdtempSync(path.join(base, 'xget-ui-test-'));
const env = { ...process.env, XGET_TEST_PROFILE: profile };
delete env.ELECTRON_RUN_AS_NODE;
const entry = process.argv.includes('--smoke') ? 'smoke.js' : 'test_parse_ui.js';
const result = spawnSync(require('electron'), [path.join(__dirname, entry), '--disable-gpu'], {
  env, encoding: 'utf8', timeout: 45000, windowsHide: true,
});
// The harness emits no account data or external URLs.
console.log(result.stdout || '');
if (result.status !== 0) console.error(result.stderr || result.error?.message || 'UI test failed');
if (fs.existsSync(profile) && fs.realpathSync(profile) === profile && path.dirname(profile) === base && path.basename(profile).startsWith('xget-ui-test-')) {
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 }); }
  catch { console.warn('Isolated UI test profile could not be removed; no personal data was used.'); }
}
process.exitCode = result.status === 0 ? 0 : 1;
