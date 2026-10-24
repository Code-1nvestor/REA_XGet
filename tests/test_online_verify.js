/**
 * 在线验证集成测试
 * 起本地验证服务 → 客户端 license.activate 在线激活 → 验证降级逻辑
 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const license = require('../src/main/license');

const PORT = 8793;
const SERVER = path.join(__dirname, '..', 'tools', 'server', 'verify-server.js');
const KEY = 'change-me-admin-key-0000000000000000';
const BASE = `http://127.0.0.1:${PORT}`;

let pass = 0;
let fail = 0;
function check(name, cond) {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name}`); }
}

function post(pathname, body, apiKey) {
  return fetch(BASE + pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(apiKey ? { 'X-API-Key': apiKey } : {}) },
    body: JSON.stringify(body),
  }).then((r) => r.json());
}

(async () => {
  // 起服务
  const server = spawn(process.execPath, [SERVER], {
    env: { ...process.env, PORT: String(PORT), ADMIN_KEY: KEY },
    stdio: 'ignore',
  });
  await new Promise((r) => setTimeout(r, 1200));

  const machineId = license.getMachineId();
  const serverConfig = { enabled: true, url: BASE + '/api/verify', apiKey: '' };
  const code = 'ONLINE-TEST-CODE-0001';

  console.log('=== 在线验证集成测试 ===');

  // 1. 添加激活码到服务器
  await post('/api/admin/add', { code, level: 'pro', expireAt: 0 }, KEY);

  // 2. 客户端在线激活
  const r1 = await license.activate(code, serverConfig);
  check('在线激活成功', r1.success === true && r1.level === 'pro');
  check('激活来源为 online', r1.source === 'online');

  // 3. 激活后等级为 pro
  check('激活后等级 pro', license.getLevel() === 'pro');

  // 4. 网络失败降级：停服务后用本地码激活
  server.kill();
  await new Promise((r) => setTimeout(r, 500));
  const localCode = license.generateCode('CHANGE_ME_pro_secret_请替换为随机32字节hex_00000000', 'pro', machineId, 0, 'XGETPRO');
  const r2 = await license.activate(localCode, { enabled: true, url: BASE + '/api/verify' });
  check('服务不可达时降级本地验证', r2.success === true && r2.source === 'local');

  console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
  process.exit(fail === 0 ? 0 : 1);
})();
