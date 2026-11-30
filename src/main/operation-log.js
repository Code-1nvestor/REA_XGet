'use strict';
// Only fixed enums cross the disk boundary. Raw engine text is inspected in memory only.
const fs = require('fs');
const path = require('path');
const MAX_LOG_BYTES = 64 * 1024;
const PHASES = new Set(['parse', 'download']);
const CODES = new Set([
  'STARTED', 'COMPLETED', 'BROWSER_EXTENSION_UPDATE_REQUIRED', 'BROWSER_AUTH_REVOKED',
  'BROWSER_EXTENSION_REQUIRED', 'BROWSER_EXTENSION_TIMEOUT', 'BROWSER_SITE_UNSUPPORTED',
  'BROWSER_AUTH_INVALID', 'BROWSER_SETUP_FAILED', 'SESSION_REAUTH_REQUIRED', 'INVALID_URL',
  'TOOL_MISSING', 'RUNTIME_MISSING', 'FFMPEG_MISSING', 'FORMAT_UNAVAILABLE', 'NO_MEDIA_FORMATS', 'COOKIE_BROWSER',
  'COOKIE_LOCKED', 'COOKIE_DECRYPT', 'COOKIE_MISSING', 'AUTH_REQUIRED', 'RUNTIME_FAILED',
  'TIMEOUT', 'NETWORK', 'UNAVAILABLE', 'OUTPUT_INVALID', 'OUTPUT_TOO_LARGE', 'START_FAILED', 'UNKNOWN',
  'DOWNLOAD_OUTPUT_INVALID', 'OUTPUT_WRITE_FAILED', 'SUBTITLE_UNAVAILABLE', 'LICENSE_BLOCKED', 'PLAYLIST_PREVIEW_REQUIRED',
]);
const REASONS = new Set([
  'NONE', 'SESSION_EXPIRED', 'LOGIN_REQUIRED', 'FORMAT_UNAVAILABLE', 'HTTP_403', 'HTTP_429',
  'PROXY_AUTH', 'CONNECTION_FAILED', 'PLAYLIST_UNAVAILABLE', 'DISK_FULL', 'FILE_PERMISSION',
  'RUNTIME_FAILED', 'MERGE_FAILED', 'TOOL_START_FAILED', 'TIMEOUT',
]);

function isSessionExpired(text) {
  return /(?:cookies?|session)[^\r\n]{0,120}(?:no longer valid|(?:has |have |is |are )?expired|have (?:likely )?been rotated)/i.test(text);
}

function engineDiagnostic(error, stderr = '') {
  const message = typeof error?.message === 'string' ? error.message : '';
  // execFile echoes its arguments on the first line, including the URL and local paths.
  const output = (typeof stderr === 'string' ? stderr : '') + '\n' + message.replace(/^Command failed:[^\r\n]*/i, '');
  const text = output.replace(/\bhttps?:\/\/[^\s<>"']+/gi, '');
  return { text, reason: reasonFromText(error, text) };
}

function reasonFromText(error, text) {
  if (isSessionExpired(text)) return 'SESSION_EXPIRED';
  if (/HTTP (?:Error )?407\b|proxy authentication required/i.test(text)) return 'PROXY_AUTH';
  if (/\b(?:not a bot|(?:log[ -]?in|sign[ -]?in)[ _-](?:is )?required|authentication (?:is )?required)\b/i.test(text)
    || /\b(?:sign|log) in (?:to (?:confirm|verify|watch|view|play|continue)|if you(?:['’]ve| have) been granted access)\b/i.test(text)
    || /\b(?:must|need to|required to) (?:sign|log) in\b|(?:^|:)\s*(?:please )?(?:sign|log) in[.!]?\s*$/im.test(text)) return 'LOGIN_REQUIRED';
  if (/playlist[^\r\n]{0,150}(?:does not exist|not available|unavailable|private|deleted|removed)/i.test(text)) return 'PLAYLIST_UNAVAILABLE';
  if (/requested format[^\r\n]*not available|no (?:video )?formats found|no suitable formats/i.test(text)) return 'FORMAT_UNAVAILABLE';
  if (/HTTP (?:Error )?429\b|too many requests/i.test(text)) return 'HTTP_429';
  if (/HTTP (?:Error )?403\b/i.test(text)) return 'HTTP_403';
  if (error?.code === 'ENOSPC' || /no space left on device|disk (?:is )?full|not enough space on (?:the )?disk/i.test(text)) return 'DISK_FULL';
  if (error?.code === 'ENOENT') return 'TOOL_START_FAILED';
  if (error?.code === 'EACCES' || error?.code === 'EPERM' || /permission denied|access is denied|operation not permitted/i.test(text)) return 'FILE_PERMISSION';
  if (/no supported javascript|javascript runtime|n challenge|nsig extraction|signature solving|challenge solving/i.test(text)) return 'RUNTIME_FAILED';
  if (/error (?:while|when) merging|merg(?:er|ing)[^\r\n]{0,100}(?:failed|error)|postprocessing[^\r\n]{0,100}(?:error|failed)/i.test(text)) return 'MERGE_FAILED';
  if (error?.killed || error?.code === 'ETIMEDOUT' || /timed out|timeout/i.test(text)) return 'TIMEOUT';
  if (/proxyerror|unable to download webpage|connection (?:reset|refused|aborted|closed)|network is unreachable|name resolution|resolve host|certificate verify failed|WinError 10013|ECONNRESET|ECONNREFUSED|ENOTFOUND/i.test(text)) return 'CONNECTION_FAILED';
  if (/\buse --cookies(?:-from-browser)?\b[^\r\n]{0,100}\bfor (?:the )?authentication\b/i.test(text)) return 'LOGIN_REQUIRED';
  return 'NONE';
}

function diagnosticReason(error, stderr) {
  return engineDiagnostic(error, stderr).reason;
}

function createOperationLog(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) return () => {};
  const target = path.join(directory, 'operation-events.jsonl');
  const previous = path.join(directory, 'operation-events.previous.jsonl');
  return (phase, code, reason = 'NONE', exitCode = null) => {
    if (!PHASES.has(phase) || !CODES.has(code) || !REASONS.has(reason)) return;
    // Exit codes are numbers, never arbitrary error objects or subprocess text.
    const safeExit = Number.isSafeInteger(exitCode) && exitCode >= -2147483648 && exitCode <= 2147483647 ? exitCode : null;
    try {
      const line = JSON.stringify({ at: new Date().toISOString(), pid: process.pid, phase, code, reason, exitCode: safeExit }) + '\n';
      if (fs.existsSync(target) && fs.statSync(target).size + Buffer.byteLength(line) > MAX_LOG_BYTES) fs.renameSync(target, previous);
      fs.appendFileSync(target, line, { encoding: 'utf8', mode: 0o600 });
    } catch { /* Diagnostics must not break parsing/downloads or print raw failures. */ }
  };
}

module.exports = { createOperationLog, diagnosticReason, engineDiagnostic, isSessionExpired, MAX_LOG_BYTES };
