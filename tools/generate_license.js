/**
 * 激活码生成工具（开发者自用，不进安装包）
 *
 * 用法：
 *   node tools/generate_license.js pro  <机器码> [有效期天数]
 *   node tools/generate_license.js admin <机器码>
 *
 * 说明：
 *   - 机器码可在软件的「设置 → 授权信息」里查看
 *   - 生成 pro 激活码时需先在本文件底部填入与 src/main/license.js 一致的密钥
 *   - 有效期天数省略则永久有效
 *
 * ⚠️ 发布前务必把下面的密钥改成与 src/main/license.js 完全一致的自定义随机串
 */
const crypto = require('crypto');

// ===== 与 src/main/license.js 保持一致的密钥（务必同步修改） =====
const LICENSE_SECRET = 'CHANGE_ME_pro_secret_请替换为随机32字节hex_00000000';
const ADMIN_SECRET = 'CHANGE_ME_admin_secret_请替换为随机32字节hex_11111111';

function hmacSign(secret, data) {
  return crypto.createHmac('sha256', secret).update(data).digest('hex').toUpperCase();
}

function generateCode(secret, level, machineId, expireAt, prefix) {
  const payload = `${level}:${machineId}:${expireAt}`;
  const sig = hmacSign(secret, payload).slice(0, 20);
  const machinePart = machineId.slice(0, 4);
  const expPart = expireAt === 0 ? '00000000' : String(expireAt).slice(-8);
  const body = `${prefix}${machinePart}${expPart}${sig}`;
  return body.match(/.{1,4}/g).join('-');
}

const args = process.argv.slice(2);
const type = (args[0] || '').toLowerCase();
const machineId = (args[1] || '').trim().toUpperCase();
const days = parseInt(args[2] || '0', 10);

if (!machineId || machineId.length < 4) {
  console.log('用法: node tools/generate_license.js <pro|admin> <机器码16位> [有效期天数]');
  console.log('示例: node tools/generate_license.js pro 1A2B3C4D5E6F7080 365');
  console.log('      机器码在软件「设置→授权信息」中查看');
  process.exit(1);
}

const expireAt = days > 0 ? Math.floor(Date.now() / 1000) + days * 86400 : 0;

if (type === 'admin') {
  const code = generateCode(ADMIN_SECRET, 'admin', machineId, expireAt, 'XGETADM');
  console.log('\n管理员激活码（开发者自用，全部功能 + 管理员标识）:');
  console.log('  ' + code);
  console.log(expireAt ? `  （${days} 天后过期）` : '  （永久有效）');
} else if (type === 'pro') {
  const code = generateCode(LICENSE_SECRET, 'pro', machineId, expireAt, 'XGETPRO');
  console.log('\n专业版激活码（可发给付费用户）:');
  console.log('  ' + code);
  console.log(expireAt ? `  （${days} 天后过期）` : '  （永久有效）');
} else {
  console.log('未知类型: ' + type + '（只支持 pro / admin）');
  process.exit(1);
}
