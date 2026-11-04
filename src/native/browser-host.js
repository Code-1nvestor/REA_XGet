'use strict';
// No diagnostics on stdout: it belongs exclusively to Chrome's framed protocol.
const fs = require('fs');
const net = require('net');
const path = require('path');
const { encode, decoder } = require('./native-protocol');
const { ORIGIN } = require('./browser-auth-policy');
if (process.argv[2] !== ORIGIN) process.exit(1);
const { createDiagnostics } = require('./auth-diagnostics');
const record = createDiagnostics(__dirname, 'native');
record('HOST_STARTED');
let endpoint;
let endpointText;
try {
  endpointText = fs.readFileSync(path.join(__dirname, 'endpoint.json'), 'utf8');
} catch { record('ENDPOINT_UNAVAILABLE'); process.exit(1); }
try {
  endpoint = JSON.parse(endpointText);
  if (!endpoint || !/^\\\\\.\\pipe\\xget-auth-[a-f0-9]{32}$/.test(endpoint.pipe) || !/^[a-f0-9]{64}$/.test(endpoint.token)) throw new Error('Invalid endpoint');
} catch { record('ENDPOINT_INVALID'); process.exit(1); }
endpointText = null;
const socket = net.connect(endpoint.pipe);
let stopped = false;
const stop = reason => {
  if (stopped) return;
  stopped = true;
  record(reason);
  socket.destroy();
  process.exit(0);
};
socket.on('error', () => stop('PIPE_ERROR'));
socket.on('close', () => stop('PIPE_CLOSED'));
process.stdin.on('error', () => stop('STDIN_ERROR'));
process.stdin.on('end', () => stop('STDIN_ENDED'));
process.stdout.on('error', () => stop('STDOUT_ERROR'));
socket.on('connect', () => {
  record('PIPE_CONNECTED');
  socket.write(encode({ type: 'hello', token: endpoint.token, origin: ORIGIN }));
  endpoint = null;
  process.stdin.on('data', decoder(message => socket.write(encode(message)), () => stop('INVALID_STDIN_FRAME')));
  process.stdin.resume();
});
socket.on('data', decoder(message => process.stdout.write(encode(message)), () => stop('INVALID_PIPE_FRAME')));
