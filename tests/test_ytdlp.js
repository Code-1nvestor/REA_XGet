const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { execFile } = require('node:child_process');
const ytdlp = require('../src/main/ytdlp');
const tools = { ytDlp: 'C:\\Test Tools\\yt-dlp.exe', node: 'C:\\Test Tools\\node.exe', ffmpeg: 'C:\\Test Tools\\ffmpeg\\ffmpeg.exe' };
const url = 'https://www.youtube.com/watch?v=example';
const config = { useCookies: true, cookieBrowser: 'chrome', preferMp4: true };
const sample = { id: 'example', title: 'Video', duration: 188, http_headers: { Cookie: 'SECRET' }, formats: [{ height: 1080, url: 'SECRET', http_headers: { Cookie: 'SECRET' }, ext: 'mp4' }] };

async function run(result, cfg = config) {
  let calls = 0, cleaned = 0, args;
  const value = await ytdlp.parse(url, cfg, tools, {
    exists: () => true,
    createContext: () => ({ env: {}, writeCookies: () => 'synthetic-cookie-file', cleanup: () => cleaned++ }),
    cookieProvider: async () => 'test-only',
    execFile: (exe, passed, opts, cb) => { calls++; args = passed; cb(result.error, result.stdout || '', result.stderr || ''); },
  });
  return { value, calls, cleaned, args };
}

test('runtime paths with spaces and Cookie policy are passed as individual arguments; metadata excludes secrets', async () => {
  const r = await run({ stdout: JSON.stringify(sample) });
  assert.equal(r.value.success, true);
  assert.equal(r.value.infos[0].duration, 188);
  assert.equal(JSON.stringify(r.value).includes('SECRET'), false);
  assert.equal(r.args[r.args.indexOf('--js-runtimes') + 1], 'node:' + tools.node);
  assert.equal(r.args[r.args.indexOf('--cookies-from-browser') + 1], 'chrome');
  for (const flag of ['--ignore-config', '--no-cache-dir', '--no-remote-components', '--skip-download']) assert.ok(r.args.includes(flag));
  assert.equal(r.args.includes('--dump-json'), false);
  assert.equal(r.args[r.args.indexOf('--print') + 1], ytdlp.PARSE_OUTPUT_TEMPLATE);
  assert.deepEqual(r.args.slice(-2), ['--', url]);
  assert.equal(r.cleaned, 1);
});

for (const [text, code] of [
  ['Could not copy Chrome cookie database', 'COOKIE_LOCKED'],
  ['Failed to decrypt with DPAPI', 'COOKIE_DECRYPT'],
  ['could not find chrome cookies database', 'COOKIE_MISSING'],
  ['Sign in to confirm you’re not a bot', 'AUTH_REQUIRED'],
  ['No supported JavaScript runtime could be found', 'RUNTIME_FAILED'],
  ['Unable to download webpage: Connection refused', 'NETWORK'],
  ['Video unavailable', 'UNAVAILABLE'],
  ['Requested format is not available', 'NO_MEDIA_FORMATS'],
  ['ffmpeg not found', 'FFMPEG_MISSING'],
]) {
  test(code + ' is actionable and never retries anonymously', async () => {
    const r = await run({ error: new Error('exit 1'), stderr: text + ' SECRET' });
    assert.equal(r.value.code, code);
    assert.ok(r.value.action);
    assert.equal(JSON.stringify(r.value).includes('SECRET'), false);
    assert.equal(r.calls, 1);
    assert.equal(r.cleaned, 1);
  });
}

test('explicit site verification wins over a format error in either order', async () => {
  const login = 'Sign in to confirm you are not a bot.';
  const format = 'Requested format is not available.';
  for (const cfg of [{ ...config, cookieSource: 'extension' }, config, { useCookies: false }]) {
    for (const stderr of [login + '\n' + format, format + '\n' + login]) {
      const r = await run({ error: new Error('exit 1'), stderr: stderr + ' SECRET' }, cfg);
      assert.equal(r.value.code, ytdlp.usesExtension(cfg) ? 'SESSION_REAUTH_REQUIRED' : 'AUTH_REQUIRED');
      assert.equal(r.value.reason, 'LOGIN_REQUIRED');
      assert.match(r.value.error, /网站要求登录或验证/);
      assert.doesNotMatch(r.value.action, /其他画质/);
      assert.doesNotMatch(JSON.stringify(r.value), /SECRET/);
      assert.equal(r.calls, 1);
    }
  }
});

test('a format failure before selection does not request another quality or browser authorization', async () => {
  const cfg = { ...config, cookieSource: 'extension' };
  for (const stderr of ['Requested format is not available.', 'No video formats found!', 'No suitable formats.\nYou can also use --cookies-from-browser.']) {
    const r = await run({ error: new Error('exit 1'), stderr }, cfg);
    assert.equal(r.value.code, 'NO_MEDIA_FORMATS');
    assert.equal(r.value.reason, 'FORMAT_UNAVAILABLE');
    assert.match(r.value.error, /可下载的音视频格式/);
    assert.doesNotMatch(r.value.error + r.value.action, /所选|其他画质|重新授权/);
  }
});

test('a proxy requiring authentication must not mark the Chrome session as needing verification', async () => {
  const r = await run({ error: new Error('exit 1'), stderr: 'HTTP Error 407: Proxy Authentication Required' }, { ...config, cookieSource: 'extension' });
  assert.equal(r.value.code, 'NETWORK');
  assert.equal(r.value.reason, 'PROXY_AUTH');
});

test('disabled Chrome extension route gives a verification action that keeps Chrome open', async () => {
  const cfg = { ...config, cookieSource: 'extension', privacyMode: true };
  const r = await run({ error: new Error('Sign in to confirm you are not a bot.') }, cfg);
  assert.equal(r.value.code, 'AUTH_REQUIRED');
  assert.match(r.value.action, /保持 Chrome 打开/);
  assert.match(r.value.action, /关闭隐私模式/);
});

test('optional login advice, URL words and echoed command arguments are not site verification', async () => {
  const cfg = { ...config, cookieSource: 'extension' };
  const format = 'Requested format is not available.';
  const error = new Error('Command failed: yt-dlp -- https://example.test/decrypt\n' + format);
  const r = await run({ error, stderr: 'WARNING: Sign in for higher-quality formats.\n' + format }, cfg);
  assert.equal(r.value.code, 'NO_MEDIA_FORMATS');
  const forbidden = await run({ error: new Error('exit 1'), stderr: 'HTTP Error 403 at https://example.test/login-required/file' }, cfg);
  assert.equal(forbidden.value.code, 'NETWORK');
  assert.equal(forbidden.value.reason, 'HTTP_403');
});

test('privacy mode and disabled Cookies omit browser access; proxy still applies', async () => {
  for (const cfg of [{ ...config, privacyMode: true }, { ...config, useCookies: false }]) {
    cfg.proxy = { enabled: true, type: 'socks5', server: 'localhost', port: '1080' };
    const r = await run({ error: new Error('Sign in') }, cfg);
    assert.equal(r.args.includes('--cookies-from-browser'), false);
    assert.equal(r.args[r.args.indexOf('--proxy') + 1], 'socks5://localhost:1080');
    assert.equal(r.value.code, 'AUTH_REQUIRED');
    if (cfg.privacyMode) assert.match(r.value.action, /隐私模式/);
  }
});

test('preflight rejects missing runtime, invalid URL and unexpected browser without spawning', async () => {
  let calls = 0;
  const deps = { exists: file => file !== tools.node, execFile: () => calls++ };
  assert.equal((await ytdlp.parse(url, config, tools, deps)).code, 'RUNTIME_MISSING');
  for (const invalid of ['file:///C:/test', '--exec=anything', 'https://name:secret@example.com']) {
    assert.equal((await ytdlp.parse(invalid, config, tools, deps)).code, 'INVALID_URL');
  }
  assert.equal(ytdlp.validate(url, { ...config, cookieBrowser: 'chrome:another-profile' }, tools, () => true).code, 'COOKIE_BROWSER');
  assert.equal(calls, 0);
});

test('timeouts, spawn failure and malformed metadata release the invocation', async () => {
  const error = Object.assign(new Error('timeout SECRET'), { killed: true });
  assert.equal((await run({ error })).value.code, 'TIMEOUT');
  for (const stdout of ['', '{}', '[]', 'not json']) {
    const r = await run({ stdout });
    assert.equal(r.value.code, 'OUTPUT_INVALID');
    assert.equal(r.cleaned, 1);
  }
  assert.equal(ytdlp.classifyError({ code: 'ENOENT' }).code, 'START_FAILED');
});

test('invocation cleanup only deletes its own temporary directory', () => {
  const a = ytdlp.createContext(), b = ytdlp.createContext();
  fs.writeFileSync(require('path').join(a.env.TEMP, 'test-copy'), 'test data');
  a.cleanup();
  assert.equal(fs.existsSync(a.env.TEMP), false);
  assert.equal(fs.existsSync(b.env.TEMP), true);
  b.cleanup();
});

test('explicit expired or rotated browser session takes priority over a later HTTP or format error', () => {
  const cfg = { ...config, cookieSource: 'extension' };
  for (const message of ['The provided YouTube account cookies are no longer valid. HTTP Error 403', 'Session has expired. Requested format is not available', 'Cookies have likely been rotated in the browser']) {
    const error = ytdlp.classifyError(new Error('exit'), message, cfg);
    assert.equal(error.code, 'SESSION_REAUTH_REQUIRED'); assert.match(error.action, /保持 Chrome 打开/);
  }
  assert.equal(ytdlp.classifyError(new Error('HTTP Error 403'), '', cfg).code, 'NETWORK');
});

test('real child output overflow reports its own cause and cleans up without changing authorization', async () => {
  let cleaned = 0, calls = 0;
  const cfg = { useCookies: true, cookieBrowser: 'chrome', cookieSource: 'extension' };
  const result = await ytdlp.parse(url, cfg, tools, {
    exists: () => true,
    createContext: () => ({ env: { ...process.env }, writeCookies: () => 'unused-synthetic-cookie-file', cleanup: () => cleaned++ }),
    cookieProvider: async () => 'SYNTHETIC_SECRET',
    execFile(executable, args, options, callback) {
      calls++;
      assert.equal(options.maxBuffer, 10 * 1024 * 1024, 'Keep a bounded output limit after projection');
      // A real local child exceeds the production buffer. It cannot access a
      // website or account, and no Cookie argument is forwarded to it.
      return execFile(process.execPath, ['-e', 'process.stdout.write("SYNTHETIC_SECRET" + "x".repeat(10 * 1024 * 1024))'], options, callback);
    },
  });
  assert.equal(result.code, 'OUTPUT_TOO_LARGE');
  assert.doesNotMatch(result.action, /Cookie|登录|授权|关闭浏览器/);
  assert.equal(JSON.stringify(result).includes('SYNTHETIC_SECRET'), false);
  assert.equal(calls, 1);
  assert.equal(cleaned, 1);
});
