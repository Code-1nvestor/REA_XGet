const { spawnSync } = require('node:child_process');
const path = require('node:path');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_OPTIONS;
const args = ['.', '--disable-gpu'];
if (process.argv.includes('--dev')) args.push('--dev');
const result = spawnSync(require('electron'), args, {
  cwd: path.join(__dirname, '..'), env, stdio: 'inherit', shell: false,
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
