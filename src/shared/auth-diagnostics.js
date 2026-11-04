'use strict';
// Deliberately accept only fixed event names: never log payloads, errors, paths or credentials.
const fs = require('fs');
const path = require('path');
const MAX_LOG_BYTES = 32 * 1024;
const EVENTS = {
  native: new Set(['HOST_STARTED', 'ENDPOINT_UNAVAILABLE', 'ENDPOINT_INVALID', 'PIPE_CONNECTED', 'PIPE_ERROR', 'PIPE_CLOSED', 'STDIN_ERROR', 'STDIN_ENDED', 'STDOUT_ERROR', 'INVALID_STDIN_FRAME', 'INVALID_PIPE_FRAME']),
  bridge: new Set(['BRIDGE_STARTED', 'BRIDGE_START_FAILED', 'SERVER_ERROR', 'BRIDGE_CLOSED', 'CONNECTION_LIMIT', 'HANDSHAKE_TIMEOUT', 'SOCKET_ERROR', 'SOCKET_CLOSED', 'HELLO_REJECTED', 'CONNECTION_REPLACED', 'CONNECTED', 'PROTOCOL_MISMATCH', 'AUTHORIZED', 'INVALID_FRAME', 'COOKIE_TIMEOUT', 'REAUTH_REQUIRED', 'REVOKED', 'RECOVERY_WAIT', 'RECOVERY_READY', 'RECOVERY_TIMEOUT', 'STATE_WRITE_FAILED']),
};
function createDiagnostics(directory, source) {
  const allowed = EVENTS[source];
  if (!allowed || typeof directory !== 'string' || !path.isAbsolute(directory)) return () => {};
  const target = path.join(directory, `${source}-events.jsonl`);
  return event => {
    if (!allowed.has(event)) return;
    try {
      const line = JSON.stringify({ at: new Date().toISOString(), pid: process.pid, event }) + '\n';
      if (fs.existsSync(target) && fs.statSync(target).size + Buffer.byteLength(line) > MAX_LOG_BYTES) {
        fs.renameSync(target, path.join(directory, `${source}-events.previous.jsonl`));
      }
      fs.appendFileSync(target, line, { encoding: 'utf8', mode: 0o600 });
    } catch { /* Diagnostics must never interrupt authorization or print raw failures. */ }
  };
}
module.exports = { createDiagnostics, MAX_LOG_BYTES };
