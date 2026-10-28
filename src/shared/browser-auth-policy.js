'use strict';
const HOST = 'com.xgetclone.browser_auth';
const EXTENSION_ID = 'lilklfijmpefnimmamnaebbkjeolbjkp';
const ORIGIN = `chrome-extension://${EXTENSION_ID}/`;
function authError(code) { return Object.assign(new Error(code), { code }); }
function supportedUrl(value) {
  try {
    const u = new URL(value);
    return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password &&
      (u.hostname === 'youtu.be' || u.hostname === 'youtube.com' || u.hostname.endsWith('.youtube.com'));
  } catch { return false; }
}
function cookieText(cookies, now = Date.now() / 1000) {
  if (!Array.isArray(cookies) || cookies.length > 500) throw authError('BROWSER_AUTH_INVALID');
  const lines = ['# Netscape HTTP Cookie File'];
  for (const c of cookies) {
    if (!c || typeof c !== 'object') throw authError('BROWSER_AUTH_INVALID');
    const { domain, name, value, path = '/' } = c;
    if (![domain, name, value, path].every(v => typeof v === 'string' && v.length <= 16384 && !/[\x00-\x1f\x7f]/.test(v))) throw authError('BROWSER_AUTH_INVALID');
    const host = domain.replace(/^\./, '');
    if (!(host === 'youtube.com' || host.endsWith('.youtube.com')) || !/^[.a-z0-9-]+$/i.test(domain) || !name || !path.startsWith('/')) throw authError('BROWSER_AUTH_INVALID');
    if (c.partitionKey) continue; // Netscape files cannot represent partitioned cookies.
    const expiry = c.session ? 0 : Math.floor(c.expirationDate || 0);
    if (!Number.isFinite(expiry) || expiry < 0) throw authError('BROWSER_AUTH_INVALID');
    if (expiry && expiry <= now) continue;
    lines.push(`${c.httpOnly ? '#HttpOnly_' : ''}${domain}\t${domain.startsWith('.') ? 'TRUE' : 'FALSE'}\t${path}\t${c.secure ? 'TRUE' : 'FALSE'}\t${expiry}\t${name}\t${value}`);
  }
  if (lines.length === 1) throw authError('SESSION_REAUTH_REQUIRED');
  const result = lines.join('\n') + '\n';
  if (Buffer.byteLength(result) > 200 * 1024) throw authError('BROWSER_AUTH_INVALID');
  return result;
}
module.exports = { HOST, EXTENSION_ID, ORIGIN, supportedUrl, cookieText, authError };
