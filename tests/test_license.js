/**
 * 授权模块单元测试
 * 覆盖：激活码生成/校验、机器码绑定、过期、免费版限流、管理员权限
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const license = require('../src/main/license');

// 与 src/main/license.js 内置密钥一致（占位值）
const LIC = 'CHANGE_ME_pro_secret_请替换为随机32字节hex_00000000';
const ADM = 'CHANGE_ME_admin_secret_请替换为随机32字节hex_11111111';

let pass = 0;
let fail = 0;
function check(name, cond) {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name}`); }
}

console.log('=== 授权模块测试 ===');

// 1. 机器码
const machineId = license.getMachineId();
check('机器码 16 位', machineId.length === 16);

// 2. 生成激活码
const proCode = license.generateCode(LIC, 'pro', machineId, 0, 'XGETPRO');
const adminCode = license.generateCode(ADM, 'admin', machineId, 0, 'XGETADM');
check('生成 pro 码含前缀', proCode.startsWith('XGET-PRO'));
check('生成 admin 码含前缀', adminCode.startsWith('XGET-ADM'));

// 3. 正确密钥+机器码验证通过
const verifyPro = license.verifyCode(proCode);
check('正确激活码验证通过', verifyPro.valid === true && verifyPro.level === 'pro');

// 4. 其他机器码应被拒
const otherCode = license.generateCode(LIC, 'pro', 'FFFFFFFFFFFFFFFF', 0, 'XGETPRO');
check('其他机器码被拒', license.verifyCode(otherCode).valid === false);

// 5. 伪造签名应被拒
const forged = 'XGET-PRO-PRO-' + machineId.slice(0, 4) + '-0000-' + 'A'.repeat(20);
check('伪造签名被拒', license.verifyCode(forged).valid === false);

// 6. 过期检测（时间戳设为过去）
const expiredCode = license.generateCode(LIC, 'pro', machineId, 1000, 'XGETPRO');
check('过期码被拒', license.verifyCode(expiredCode).valid === false);

// 7. 免费版限流
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xget_lic_'));
license.initLicense(path.join(tmpDir, 'license.dat'));
license.initDailyCounter(path.join(tmpDir, 'daily.dat'));
check('初始等级 free', license.getLevel() === 'free');
check('初始可下载', license.canDownload({}).allowed === true);
check('免费版次数内可下载（含高清）', license.canDownload({ height: 2160 }).allowed === true);

// 8. 每日计数达上限
for (let i = 0; i < license.FREE_LIMITS.dailyDownloads; i++) {
  license.incrementDailyCount();
}
check('达到每日上限后拒绝', license.canDownload({}).allowed === false);

// 9. 管理员激活后不受限（activate 为 async，需 await）
(async () => {
  const admResult = await license.activate(adminCode);
  check('管理员码激活成功', admResult.success === true && admResult.level === 'admin');
  check('管理员可下载 8K', license.canDownload({ height: 4320 }).allowed === true);
  check('isAdmin 为 true', license.isAdmin() === true);

  // 10. 授权文件持久化恢复
  license.initLicense(path.join(tmpDir, 'license.dat'));
  check('授权状态持久化恢复', license.getLevel() === 'admin');

  // 清理
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}

  console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
  process.exit(fail === 0 ? 0 : 1);
})();
