/**
 * XGet Clone 在线验证服务端 — 纯 Node.js 零依赖参考实现
 *
 * 用法：
 *   node verify-server.js            # 默认 8787 端口
 *   PORT=9000 node verify-server.js  # 自定义端口
 *
 * 激活码存在 ./licenses.json（首次运行自动创建）
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 8787;
const DATA_FILE = path.join(__dirname, 'licenses.json');

// 管理密钥（改成你自己的随机串，与客户端 X-API-Key 对应）
// 生成随机串：node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
const ADMIN_KEY = process.env.ADMIN_KEY || 'change-me-admin-key-0000000000000000';

// 加载/保存激活码表
function loadLicenses() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8'));
  } catch (e) {
    return {};
  }
}
function saveLicenses(data) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf-8');
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 1e6) req.destroy(); });
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); } catch (e) { resolve({}); }
    });
  });
}

const server = http.createServer(async (req, res) => {
  // CORS 预检
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-API-Key',
    });
    return res.end();
  }

  const url = req.url.split('?')[0];

  // ===== 验证接口 =====
  if (url === '/api/verify' && req.method === 'POST') {
    const { machineId, code } = await readBody(req);
    if (!machineId || !code) {
      return sendJson(res, 200, { valid: false, level: 'free', expireAt: 0, reason: '参数缺失' });
    }
    const licenses = loadLicenses();
    const rec = licenses[code];
    if (!rec) {
      return sendJson(res, 200, { valid: false, level: 'free', expireAt: 0, reason: '激活码不存在' });
    }
    if (rec.active === false) {
      return sendJson(res, 200, { valid: false, level: 'free', expireAt: 0, reason: '激活码已被吊销' });
    }
    if (rec.machineId && rec.machineId !== machineId) {
      return sendJson(res, 200, { valid: false, level: 'free', expireAt: 0, reason: '激活码已在其他设备使用' });
    }
    if (rec.expireAt !== 0 && Date.now() / 1000 > rec.expireAt) {
      return sendJson(res, 200, { valid: false, level: 'free', expireAt: 0, reason: '激活码已过期' });
    }
    // 首次激活：绑定机器码
    if (!rec.machineId) {
      rec.machineId = machineId;
      saveLicenses(licenses);
    }
    return sendJson(res, 200, { valid: true, level: rec.level, expireAt: rec.expireAt, reason: '' });
  }

  // ===== 管理接口：添加/更新激活码 =====
  if (url === '/api/admin/add' && req.method === 'POST') {
    if (req.headers['x-api-key'] !== ADMIN_KEY) {
      return sendJson(res, 401, { error: 'unauthorized' });
    }
    const { code, level, expireAt } = await readBody(req);
    if (!code || !level) {
      return sendJson(res, 400, { error: 'code 和 level 必填' });
    }
    const licenses = loadLicenses();
    licenses[code] = {
      level: level === 'admin' ? 'admin' : 'pro',
      expireAt: expireAt || 0,
      machineId: licenses[code]?.machineId || '',
      active: true,
    };
    saveLicenses(licenses);
    return sendJson(res, 200, { ok: true, code });
  }

  // ===== 管理接口：吊销激活码 =====
  if (url === '/api/admin/revoke' && req.method === 'POST') {
    if (req.headers['x-api-key'] !== ADMIN_KEY) {
      return sendJson(res, 401, { error: 'unauthorized' });
    }
    const { code } = await readBody(req);
    const licenses = loadLicenses();
    if (licenses[code]) {
      licenses[code].active = false;
      saveLicenses(licenses);
      return sendJson(res, 200, { ok: true, revoked: code });
    }
    return sendJson(res, 200, { ok: false, error: '码不存在' });
  }

  sendJson(res, 404, { error: 'not found' });
});

server.listen(PORT, () => {
  if (!fs.existsSync(DATA_FILE)) saveLicenses({});
  console.log(`XGet 验证服务已启动: http://127.0.0.1:${PORT}`);
  console.log(`验证接口: POST http://127.0.0.1:${PORT}/api/verify`);
  console.log(`管理接口: POST http://127.0.0.1:${PORT}/api/admin/add  (X-API-Key)`);
});
