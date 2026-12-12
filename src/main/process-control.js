const path = require('node:path');
const { execFile } = require('node:child_process');

// Only children created here own a process group. Never accept PIDs from IPC or storage.
const active = new Set();
const windows = process.platform === 'win32';

// Keep browser profile discovery, locale, TLS and proxy settings. Do not pass
// unrelated credentials, Node/Electron startup flags or loader overrides.
const CHILD_ENV = new Set([
  'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'PATH', 'HOME', 'USER', 'USERNAME', 'USERPROFILE',
  'APPDATA', 'LOCALAPPDATA', 'HOMEPATH', 'HOMEDRIVE', 'PROGRAMDATA', 'XDG_CONFIG_HOME',
  'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS',
]);

function childEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => CHILD_ENV.has(key.toUpperCase())));
}

function terminate(proc) {
  const live = () => proc.exitCode == null && proc.signalCode == null && !proc.killed;
  if (!live()) return;
  const fallback = () => {
    if (live()) {
      try { proc.kill('SIGKILL'); } catch { /* already exited */ }
    }
  };
  const pid = proc.pid;
  if (pid == null) return fallback();
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return;
  try {
    if (!windows) return process.kill(-pid, 'SIGKILL');
    const root = process.env.SystemRoot;
    if (!root || !/^[a-z]:[\\/]/i.test(root)) return fallback();
    const taskkill = path.win32.join(root, 'System32', 'taskkill.exe');
    execFile(taskkill, ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true, shell: false, timeout: 5000,
    }, error => { if (error) fallback(); });
  } catch { fallback(); }
}

function launch(spawn, file, args, { cwd, env, signal, timeout }) {
  signal?.throwIfAborted();
  const proc = spawn(file, args, {
    cwd, env, detached: !windows, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let timer;
  const job = { proc, reason: null, stop, refresh };
  const cancel = () => stop('CANCELLED');
  function release() {
    active.delete(job);
    signal?.removeEventListener('abort', cancel);
    clearTimeout(timer);
  }
  function stop(reason) {
    if (!active.has(job)) return;
    job.reason = reason;
    release();
    terminate(proc);
  }
  function refresh(ms = timeout) {
    if (!active.has(job)) return;
    clearTimeout(timer);
    timer = setTimeout(() => stop('TIMEOUT'), ms);
    timer.unref();
  }
  active.add(job);
  // 'exit' can precede pipe closure. Never target a PID after that point.
  proc.once('exit', release);
  proc.once('close', release);
  signal?.addEventListener('abort', cancel, { once: true });
  refresh();
  return job;
}

function stopAll() {
  for (const job of active) job.stop('CANCELLED');
}

module.exports = { launch, stopAll, childEnv };
