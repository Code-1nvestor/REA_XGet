'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
if (!process.argv.includes('--live')) throw new Error('Requires --live: registers a per-user native host and downloads a real video after manual Chrome authorization.');
const bundleArg = process.argv.find(arg => arg.startsWith('--bundle='));
if (!bundleArg) throw new Error('Pass --bundle=<built win-unpacked/resources directory>');
const bundle = path.resolve(bundleArg.slice('--bundle='.length));
if (!fs.existsSync(path.join(bundle, 'app.asar'))) throw new Error('Build not found');
const base = path.resolve(__dirname, '../.tmp_test'); fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(path.join(base, 'browser-auth-1.0.3-'));
const env = { ...process.env, XGET_AUTH_DIRECTORY: dir, XGET_AUTH_BUNDLE: bundle };
delete env.ELECTRON_RUN_AS_NODE;
console.log('BROWSER_AUTH_DIRECTORY ' + dir);
const child = spawn(require('electron'), [path.join(__dirname, 'browser_auth_acceptance.js'), '--disable-gpu'], { env, windowsHide: false, stdio: ['ignore', 'pipe', 'pipe'] });
let buffer = '';
child.stdout.on('data', data => {
  buffer += data.toString();
  const lines = buffer.split(/\r?\n/); buffer = lines.pop();
  for (const line of lines) if (line.startsWith('BROWSER_AUTH_')) console.log(line);
});
child.stderr.on('data', () => {}); // Raw Electron errors may include personal paths.
child.on('error', () => { console.log('BROWSER_AUTH_FAILURE launch'); process.exitCode = 1; });
child.on('exit', code => { process.exitCode = code || 0; });
