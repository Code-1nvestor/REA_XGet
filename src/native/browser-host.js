'use strict';
// No diagnostics on stdout: it belongs exclusively to Chrome's framed protocol.
const fs = require('fs');
const net = require('net');
const path = require('path');
const { encode, decoder } = require('./native-protocol');
const { ORIGIN } = require('./browser-auth-policy');
if (process.argv[2] !== ORIGIN) process.exit(1);
let endpoint;
try {
  endpoint = JSON.parse(fs.readFileSync(path.join(__dirname, 'endpoint.json'), 'utf8'));
  if (!/^\\\\\.\\pipe\\xget-auth-[a-f0-9]{32}$/.test(endpoint.pipe) || !/^[a-f0-9]{64}$/.test(endpoint.token)) process.exit(1);
} catch { process.exit(1); }
const socket = net.connect(endpoint.pipe);
const stop = () => { socket.destroy(); process.exit(0); };
socket.on('error', stop);
socket.on('close', stop);
process.stdin.on('error', stop);
process.stdin.on('end', stop);
process.stdout.on('error', stop);
socket.on('connect', () => {
  socket.write(encode({ type: 'hello', token: endpoint.token, origin: ORIGIN }));
  endpoint = null;
  process.stdin.on('data', decoder(message => socket.write(encode(message)), stop));
  process.stdin.resume();
});
socket.on('data', decoder(message => process.stdout.write(encode(message)), stop));
