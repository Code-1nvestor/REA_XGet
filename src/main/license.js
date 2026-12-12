/**
 * XGet Clone - 授权 / 付费限制模块（主进程）
 *
 * 授权等级：
 *   free  - 免费版：每日下载 N 次，清晰度限制 ≤1080P
 *   pro   - 专业版：激活码激活，解锁全部功能
 *   admin - 管理员：开发者自用，全部功能 + 最高权限标识
 *
 * ⚠️ 重要安全说明（务必阅读）：
 *   本模块采用「本地验证」方案——激活码用 HMAC-SHA256 签名 + 绑定机器码，
 *   授权文件做了混淆存储。这些能拦住普通用户，但**无法防住专业逆向**：
 *   任何在用户机器上运行的客户端验证，理论上都能被破解（原软件加壳+在线验证
 *   也照样被破解）。若你未来副业要收费，真正的付费控制必须依赖「服务端在线验证」
 *   （服务器校验激活码 + 下发授权），本地验证只能作为离线降级方案。
 */
const os = require('os');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// ================= 密钥配置 =================
// ⚠️ 发布前务必改成你自己的随机字符串！两个密钥不要相同。
// 生成随机密钥：node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
const LICENSE_SECRET = 'CHANGE_ME_pro_secret_请替换为随机32字节hex_00000000';
const ADMIN_SECRET = 'CHANGE_ME_admin_secret_请替换为随机32字节hex_11111111';

// 免费版限制
const FREE_LIMITS = {
  dailyDownloads: 5,      // 免费版每日下载次数限制（与原软件一致）
};

// 授权等级常量
const LEVELS = {
  FREE: 'free',
  PRO: 'pro',
  ADMIN: 'admin',
};

// 授权文件路径（由调用方注入）
let licenseFilePath = '';

// 内存中的授权状态
let currentLicense = {
  level: LEVELS.FREE,
  machineId: '',
  activatedAt: 0,
  expireAt: 0,       // 0 = 永久
  raw: '',
};

// ================= 机器码 =================
function getMachineId() {
  try {
    const info = [
      os.hostname(),
      os.userInfo().username,
      (os.cpus()[0] || {}).model || '',
      os.platform(),
      os.arch(),
    ].join('|');
    return crypto.createHash('sha256').update(info).digest('hex').slice(0, 16).toUpperCase();
  } catch (e) {
    return 'UNKNOWN00000000';
  }
}

// ================= 签名 =================
function hmacSign(secret, data) {
  return crypto.createHmac('sha256', secret).update(data).digest('hex').toUpperCase();
}

/**
 * 生成激活码
 * 格式（未分组）：PREFIX + MACHINE(4) + EXP(8) + SIG(20)
 * @param {string} secret 密钥
 * @param {string} level  等级标识 (pro/admin)
 * @param {string} machineId 机器码
 * @param {number} expireAt 过期时间戳（0=永久）
 * @param {string} prefix  前缀（XGETPRO / XGETADM）
 */
function generateCode(secret, level, machineId, expireAt, prefix) {
  const payload = `${level}:${machineId}:${expireAt}`;
  const sig = hmacSign(secret, payload).slice(0, 20);
  const machinePart = machineId.slice(0, 4);
  const expPart = expireAt === 0 ? '00000000' : String(expireAt).slice(-8);
  const body = `${prefix}${machinePart}${expPart}${sig}`;
  // 每4位分组，便于输入
  return body.match(/.{1,4}/g).join('-');
}

/**
 * 校验激活码
 * @returns {{valid:boolean, level:string, expireAt:number, reason?:string}}
 */
function verifyCode(code) {
  const normalized = (code || '').replace(/\s+/g, '').replace(/-/g, '').toUpperCase();
  if (!normalized) {
    return { valid: false, reason: '激活码为空' };
  }

  const prefixMap = [
    { prefix: 'XGETPRO', secret: LICENSE_SECRET, level: LEVELS.PRO },
    { prefix: 'XGETADM', secret: ADMIN_SECRET, level: LEVELS.ADMIN },
  ];

  for (const item of prefixMap) {
    if (!normalized.startsWith(item.prefix)) continue;

    const rest = normalized.slice(item.prefix.length);
    // MACHINE(4) + EXP(8) + SIG(20) = 32
    if (rest.length < 32) {
      return { valid: false, reason: '激活码长度不正确' };
    }
    const machinePart = rest.slice(0, 4);
    const expPart = rest.slice(4, 12);
    const sig = rest.slice(12, 32);

    const expireAt = expPart === '00000000' ? 0 : parseInt(expPart, 10);

    // 用当前机器码验证签名（需机器码前缀匹配）
    const curMachine = getMachineId();
    if (machinePart !== curMachine.slice(0, 4)) {
      return { valid: false, reason: '激活码与本机不匹配（机器码绑定）' };
    }
    if (expireAt !== 0 && Date.now() > expireAt * 1000) {
      return { valid: false, reason: '激活码已过期' };
    }

    const payload = `${item.level}:${curMachine}:${expireAt}`;
    const expectedSig = hmacSign(item.secret, payload).slice(0, 20);
    if (sig !== expectedSig) {
      return { valid: false, reason: '激活码校验失败（签名无效）' };
    }

    return { valid: true, level: item.level, expireAt };
  }

  return { valid: false, reason: '激活码格式无法识别' };
}

// ================= 授权状态管理 =================
function initLicense(filePath) {
  licenseFilePath = filePath;
  const machineId = getMachineId();
  currentLicense.machineId = machineId;

  try {
    if (fs.existsSync(licenseFilePath)) {
      const raw = fs.readFileSync(licenseFilePath, 'utf-8');
      const decoded = decodeObfuscate(raw);
      const data = JSON.parse(decoded);
      // 校验机器码（授权文件被拷贝到别的机器则失效）
      if (data.machineId === machineId) {
        currentLicense = { ...currentLicense, ...data };
      }
    }
  } catch (e) {
    // 授权文件损坏/被篡改 → 回退免费版
    currentLicense.level = LEVELS.FREE;
  }
  return currentLicense;
}

function getLicense() {
  return { ...currentLicense };
}

function getLevel() {
  return currentLicense.level;
}

function isAdmin() {
  return currentLicense.level === LEVELS.ADMIN;
}

/**
 * 在线验证（可选，需配置服务器地址）
 * 协议：POST {serverUrl}，body { machineId, code }
 *      返回 { valid:boolean, level:string, expireAt:number, reason?:string }
 * @returns {Promise<object|null>} 服务器返回的授权对象；网络失败/超时/未配置返回 null（降级本地）
 */
async function verifyOnline(serverConfig, code) {
  const url = serverConfig && serverConfig.url;
  if (!url) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (serverConfig.apiKey) headers['X-API-Key'] = serverConfig.apiKey;

    const resp = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers,
      body: JSON.stringify({ machineId: getMachineId(), code }),
      signal: controller.signal,
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    return data && typeof data.valid === 'boolean' ? data : null;
  } catch (e) {
    return null; // 网络失败/超时 → 降级本地验证
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 用当前激活码向服务器确认授权（可远程吊销/更新档位）
 * 用于：启动时 + 下载前。带缓存，5 分钟内不重复请求。
 */
let lastOnlineCheck = { at: 0, level: null, expireAt: null, source: 'local' };

async function refreshOnline(serverConfig) {
  const url = serverConfig && serverConfig.url;
  if (!url || !serverConfig.enabled) {
    lastOnlineCheck.source = 'local';
    return { source: 'local', level: currentLicense.level };
  }
  // 5 分钟缓存
  if (Date.now() - lastOnlineCheck.at < 5 * 60 * 1000) {
    return { source: lastOnlineCheck.source, level: currentLicense.level };
  }

  const result = await verifyOnline(serverConfig, currentLicense.raw || '');
  lastOnlineCheck.at = Date.now();
  if (result && result.valid) {
    // 服务器返回有效授权 → 同步更新本地（含可能的档位变更/续期）
    currentLicense.level = result.level || currentLicense.level;
    currentLicense.expireAt = result.expireAt || currentLicense.expireAt;
    currentLicense.online = true;
    lastOnlineCheck.source = 'online';
    persistLicense();
    return { source: 'online', level: currentLicense.level };
  } else if (result && !result.valid) {
    // 服务器明确拒绝（吊销/过期）→ 降级为免费版
    if (currentLicense.level !== LEVELS.FREE) {
      currentLicense.level = LEVELS.FREE;
      currentLicense.raw = '';
      persistLicense();
    }
    lastOnlineCheck.source = 'online';
    return { source: 'online', level: LEVELS.FREE, revoked: true, reason: result.reason };
  }
  // result === null（网络失败）→ 降级本地
  lastOnlineCheck.source = 'local';
  return { source: 'local', level: currentLicense.level };
}

/**
 * 激活
 * 优先在线验证（若配置），网络失败/未配置则降级本地验证
 */
async function activate(code, serverConfig) {
  // 1) 在线验证优先
  if (serverConfig && serverConfig.enabled && serverConfig.url) {
    const online = await verifyOnline(serverConfig, code);
    if (online && online.valid) {
      currentLicense = {
        level: online.level || LEVELS.PRO,
        machineId: getMachineId(),
        activatedAt: Date.now(),
        expireAt: online.expireAt || 0,
        raw: code.trim(),
        online: true,
      };
      persistLicense();
      return { success: true, level: currentLicense.level, expireAt: currentLicense.expireAt, source: 'online' };
    }
    if (online && !online.valid) {
      // 服务器明确拒绝
      return { success: false, error: online.reason || '激活码无效', source: 'online' };
    }
    // online === null（网络失败）→ 降级本地
  }

  // 2) 本地验证兜底
  const result = verifyCode(code);
  if (!result.valid) {
    return { success: false, error: result.reason || '激活码无效', source: 'local' };
  }

  currentLicense = {
    level: result.level,
    machineId: getMachineId(),
    activatedAt: Date.now(),
    expireAt: result.expireAt,
    raw: code.trim(),
    online: false,
  };
  persistLicense();
  return { success: true, level: result.level, expireAt: result.expireAt, source: 'local' };
}

function persistLicense() {
  try {
    const data = JSON.stringify(currentLicense);
    fs.writeFileSync(licenseFilePath, encodeObfuscate(data), 'utf-8');
  } catch (e) {
    console.error('保存授权失败:', e.message);
  }
}

// ================= 混淆存储（提高门槛，非加密） =================
function encodeObfuscate(text) {
  const buf = Buffer.from(text, 'utf-8');
  // 简单 XOR + Base64，防肉眼查看，不防专业逆向
  const key = Buffer.from('XGetLicense2026', 'utf-8');
  for (let i = 0; i < buf.length; i++) {
    buf[i] ^= key[i % key.length];
  }
  return buf.toString('base64');
}

function decodeObfuscate(encoded) {
  const buf = Buffer.from(encoded, 'base64');
  const key = Buffer.from('XGetLicense2026', 'utf-8');
  for (let i = 0; i < buf.length; i++) {
    buf[i] ^= key[i % key.length];
  }
  return buf.toString('utf-8');
}

// ================= 免费版每日下载次数 =================
let dailyCountPath = '';
let dailyCounter = { date: '', count: 0 };

function initDailyCounter(filePath) {
  dailyCountPath = filePath;
  const today = todayStr();
  try {
    if (fs.existsSync(dailyCountPath)) {
      const decoded = decodeObfuscate(fs.readFileSync(dailyCountPath, 'utf-8'));
      dailyCounter = JSON.parse(decoded);
    }
  } catch (e) { /* ignore */ }
  if (dailyCounter.date !== today) {
    dailyCounter = { date: today, count: 0 };
    persistDailyCounter();
  }
}

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function persistDailyCounter() {
  try {
    fs.writeFileSync(dailyCountPath, encodeObfuscate(JSON.stringify(dailyCounter)), 'utf-8');
  } catch (e) { /* ignore */ }
}

function getDailyCount() {
  if (dailyCounter.date !== todayStr()) dailyCounter = { date: todayStr(), count: 0 };
  return dailyCounter.count;
}

function incrementDailyCount() {
  const today = todayStr();
  if (dailyCounter.date !== today) {
    dailyCounter = { date: today, count: 0 };
  }
  dailyCounter.count++;
  persistDailyCounter();
}

/**
 * 检查是否允许下载
 * 免费版限制：每日下载次数（与原软件一致）。
 * 注：不再做"清晰度限制"——该限制依赖 format 字符串，选 best 可绕过，属不可靠设计。
 * @returns {{allowed:boolean, reason?:string}}
 */
function canDownload(opts = {}) {
  const level = currentLicense.level;
  if (level === LEVELS.PRO || level === LEVELS.ADMIN) {
    return { allowed: true };
  }
  // 免费版：每日下载次数限制
  if (getDailyCount() >= FREE_LIMITS.dailyDownloads) {
    return {
      allowed: false,
      reason: `免费版每日限下载 ${FREE_LIMITS.dailyDownloads} 个视频，已用完，请升级专业版`,
    };
  }
  return { allowed: true };
}

module.exports = {
  LEVELS,
  FREE_LIMITS,
  getMachineId,
  generateCode,
  verifyCode,
  initLicense,
  getLicense,
  getLevel,
  isAdmin,
  activate,
  verifyOnline,
  refreshOnline,
  initDailyCounter,
  getDailyCount,
  incrementDailyCount,
  canDownload,
};
