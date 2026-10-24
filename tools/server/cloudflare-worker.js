/**
 * XGet Clone 在线验证服务端 — Cloudflare Worker 参考实现（免费）
 *
 * 部署步骤：
 * 1. 登录 Cloudflare Dashboard → Workers & Pages → Create Worker
 * 2. 粘贴本文件内容
 * 3. 创建 KV 命名空间，绑定变量名为 `LICENSES`
 * 4. 设置环境变量 `ADMIN_KEY`（管理密钥）
 * 5. Deploy，得到形如 https://xxx.workers.dev 的地址
 *    验证接口即 https://xxx.workers.dev/api/verify
 */

// 管理密钥（在 Worker 的 Settings → Variables 里设置）
const ADMIN_KEY = typeof ADMIN_KEY_ENV !== 'undefined' ? ADMIN_KEY_ENV : 'CHANGE_ME';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const key = request.headers.get('X-API-Key');

    // CORS 预检
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, X-API-Key',
        },
      });
    }

    const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
      status,
      headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
    });

    const authKey = env.ADMIN_KEY || ADMIN_KEY;

    // ===== 验证接口 =====
    if (url.pathname === '/api/verify' && request.method === 'POST') {
      const { machineId, code } = await request.json();
      if (!machineId || !code) return json({ valid: false, level: 'free', expireAt: 0, reason: '参数缺失' });

      const rec = await env.LICENSES.get(code, 'json');
      if (!rec) return json({ valid: false, level: 'free', expireAt: 0, reason: '激活码不存在' });
      if (rec.active === false) return json({ valid: false, level: 'free', expireAt: 0, reason: '激活码已被吊销' });
      if (rec.machineId && rec.machineId !== machineId) return json({ valid: false, level: 'free', expireAt: 0, reason: '激活码已在其他设备使用' });
      if (rec.expireAt !== 0 && Date.now() / 1000 > rec.expireAt) return json({ valid: false, level: 'free', expireAt: 0, reason: '激活码已过期' });

      if (!rec.machineId) {
        rec.machineId = machineId;
        await env.LICENSES.put(code, JSON.stringify(rec));
      }
      return json({ valid: true, level: rec.level, expireAt: rec.expireAt, reason: '' });
    }

    // ===== 管理接口 =====
    if (url.pathname === '/api/admin/add' && request.method === 'POST') {
      if (key !== authKey) return json({ error: 'unauthorized' }, 401);
      const { code, level, expireAt } = await request.json();
      if (!code || !level) return json({ error: 'code 和 level 必填' }, 400);
      const existing = await env.LICENSES.get(code, 'json');
      await env.LICENSES.put(code, JSON.stringify({
        level: level === 'admin' ? 'admin' : 'pro',
        expireAt: expireAt || 0,
        machineId: existing?.machineId || '',
        active: true,
      }));
      return json({ ok: true, code });
    }

    if (url.pathname === '/api/admin/revoke' && request.method === 'POST') {
      if (key !== authKey) return json({ error: 'unauthorized' }, 401);
      const { code } = await request.json();
      const rec = await env.LICENSES.get(code, 'json');
      if (rec) {
        rec.active = false;
        await env.LICENSES.put(code, JSON.stringify(rec));
        return json({ ok: true, revoked: code });
      }
      return json({ ok: false, error: '码不存在' });
    }

    return json({ error: 'not found' }, 404);
  },
};
