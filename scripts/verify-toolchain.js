const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const root = path.join(__dirname, '..');
const manifest = require('../resources/toolchain-manifest.json');
let failed = false;
for (const entry of manifest.files) {
  const file = path.join(root, entry.path);
  const valid = fs.existsSync(file) && fs.statSync(file).size === entry.bytes &&
    crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase() === entry.sha256.toUpperCase();
  console.log(`${valid ? 'OK' : 'MISSING OR CHANGED'} ${entry.path}`);
  if (!valid) failed = true;
}
const license = path.join(root, 'resources', 'Node-LICENSE.txt');
if (!fs.existsSync(license) || crypto.createHash('sha256').update(fs.readFileSync(license)).digest('hex') !== manifest.nodeLicenseSha256) {
  console.error('Node license missing or changed');
  failed = true;
}
if (failed) {
  console.error('Build stopped. Restore reviewed tool versions; do not blindly update hashes.');
  process.exitCode = 1;
}
