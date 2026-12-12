const { spawnSync } = require('node:child_process');
const path = require('node:path');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_OPTIONS;
const acceptance = process.argv.includes('--acceptance');
const args = [acceptance ? 'tests/phase1_app.js' : '.', '--disable-gpu'];
if (acceptance) args.push('--user-data-dir=' + path.resolve(__dirname, '../.tmp_test/phase1/profile'));
if (process.argv.includes('--dev')) args.push('--dev');
const result = spawnSync(require('electron'), args, {
  cwd: path.join(__dirname, '..'), env, stdio: 'inherit', shell: false,
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
