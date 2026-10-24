# 在线验证服务端 — 接口协议与部署指南

XGet Clone 的在线授权验证，采用「**激活码 + 机器码绑定 + 档位有效期**」模型。
客户端软件内置本地验证作为离线兜底；当你配置了验证服务器后，激活和下载前都会
优先走服务器验证（服务器可随时吊销/续期/改档）。

## 一、接口协议

### 1. 验证接口（客户端调用）

```
POST {你的服务器地址}/api/verify
Content-Type: application/json
```

请求体：
```json
{
  "machineId": "E2BDAACD7A5FE694",
  "code": "XGET-PRO-XXXX-XXXX-XXXX-XXXX"
}
```

响应体（成功或失败都返回 200，用 `valid` 字段区分）：
```json
{ "valid": true,  "level": "pro", "expireAt": 1735689600, "reason": "" }
{ "valid": false, "level": "free", "expireAt": 0, "reason": "激活码已过期" }
```

字段说明：
- `valid`：是否有效
- `level`：`free` | `pro` | `admin`
- `expireAt`：Unix 秒级时间戳，`0` = 永久
- `reason`：失败原因（展示给用户）

### 2. 服务器端激活码管理（开发者自用，需鉴权）

```
POST {你的服务器地址}/api/admin/add
X-API-Key: 你的管理密钥

{ "code": "激活码", "level": "pro", "expireAt": 1735689600 }
```

## 二、服务器端数据模型

每个激活码一条记录：

| 字段 | 说明 |
|---|---|
| `code` | 激活码（唯一） |
| `level` | `pro` / `admin` |
| `expireAt` | 到期时间戳（0=永久） |
| `machineId` | 首次激活时绑定的机器码（空=未绑定） |
| `active` | 是否启用（可随时置 false 吊销） |

验证逻辑（顺序）：
1. 码不存在 → 无效
2. `active=false` → 无效（已吊销）
3. 已绑定其他机器码 → 无效（一码一机，防传播）
4. `expireAt` 已过 → 无效（已过期）
5. 全部通过 → 若未绑定则绑定当前机器码，返回 `valid=true`

## 三、参考实现

本目录提供了两个零依赖/免费方案：

1. **`verify-server.js`** — 纯 Node.js（零第三方依赖），本地测试或部署到任意 VPS：
   ```bash
   node verify-server.js
   # 默认监听 8787 端口，激活码存在 ./licenses.json
   ```

2. **`cloudflare-worker.js`** — Cloudflare Workers（免费额度），粘贴即用，
   激活码存在 Cloudflare KV。

## 四、免费/低成本部署选项

| 方案 | 成本 | 说明 |
|---|---|---|
| Cloudflare Workers + KV | 免费（10万次/天） | 推荐，全球加速 |
| Vercel / Netlify Functions | 免费额度 | 需自备数据库 |
| 腾讯云函数 SCF | 免费额度 | 国内访问快 |
| 阿里云函数计算 FC | 免费额度 | 国内访问快 |
| 任意 VPS | ~30-60元/月 | 用户量大后再考虑 |

## 五、与客户端联调

1. 部署好服务器，得到 `https://xxx.com/api/verify`
2. 用 `tools/generate_license.js` 生成激活码，录入服务器（`/api/admin/add`）
3. 软件「设置 → 授权信息 → 在线验证服务器」填入地址 + 勾选启用
4. 激活时走在线验证；服务器端删记录/置 `active=false` 即可远程吊销

## 六、安全提示

- 服务器端 `apiKey`（管理密钥）务必用强随机串，且只在 HTTPS 下传输
- 生产环境建议给 `/api/verify` 加简单限流，防被刷
- 客户端签名密钥（`src/main/license.js` 里的 `LICENSE_SECRET`）仍要改成你自己的，
  它保证离线兜底时激活码不可伪造
