// Download a pinned Windows x64 runtime into this project only; no system installation.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const manifest = require('../resources/toolchain-manifest.json');
const entry = manifest.files.find(file => file.path === 'resources/node.exe');
const target = path.join(__dirname, '..', entry.path);
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex').toUpperCase();
(async () => {
  if (fs.existsSync(target)) {
    if (hash(fs.readFileSync(target)) !== entry.sha256.toUpperCase()) throw new Error('Existing node.exe differs. Inspect it before replacing it.');
    console.log('Verified existing resources/node.exe');
    return;
  }
  const response = await fetch(entry.source, { signal: AbortSignal.timeout(120000) });
  if (!response.ok) throw new Error('Runtime download failed: HTTP ' + response.status);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length !== entry.bytes || hash(bytes) !== entry.sha256.toUpperCase()) throw new Error('Runtime checksum mismatch');
  fs.writeFileSync(target, bytes, { flag: 'wx' });
  console.log('Downloaded and verified resources/node.exe. License is versioned in resources/Node-LICENSE.txt.');
})().catch(error => { console.error(error.message); process.exitCode = 1; });
