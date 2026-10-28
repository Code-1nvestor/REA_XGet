'use strict';
// Chrome native messaging uses a little-endian byte length followed by UTF-8 JSON.
const MAX_BYTES = 256 * 1024;
function encode(value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  if (!body.length || body.length > MAX_BYTES) throw new Error('Invalid frame size');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}
function decoder(onMessage, onError) {
  let buffer = Buffer.alloc(0);
  let failed = false;
  return chunk => {
    if (failed) return;
    try {
      // Process incrementally, including several frames in one transport chunk.
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const length = buffer.readUInt32LE(0);
        if (!length || length > MAX_BYTES) throw new Error('Invalid frame size');
        if (buffer.length < 4 + length) break;
        const message = JSON.parse(buffer.subarray(4, 4 + length).toString('utf8'));
        buffer = buffer.subarray(4 + length);
        if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('Invalid message');
        onMessage(message);
      }
    } catch { failed = true; buffer = Buffer.alloc(0); onError(); }
  };
}
module.exports = { encode, decoder, MAX_BYTES };
