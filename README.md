# XGet Clone

## 第一阶段稳定性开发分支

当前开发分支为 `codex/phase1-stability`，Windows 本地验收待完成。接续开发先看 [项目进度](docs/PROJECT_STATUS.md)，再按 [Windows 隔离验收说明](docs/WINDOWS_ACCEPTANCE_PHASE1.md) 操作。需要 Node.js 24 LTS 和 Electron 45.7.0。下方旧版安装、测试与发布记录保留作历史参考。

Aigosoft XGet (Video Converter Pro) 的洁净室重实现。

> **2026-10-24 审查基线：** 当前仍有文件覆盖、下载任务管理及安全方面的未修复问题。下方原始开发状态表不等于完整验收结果；接手项目请先阅读 [当前项目状态](docs/PROJECT_STATUS.md)、[版本管理说明](docs/VERSION_CONTROL.md) 和 [协作约定](AGENTS.md)。本地 Git 基线用于保存现状，未修复软件源码。

> **2026-10-25 / 1.0.1：** 已按用户授权修复 YouTube 解析运行组件及 Cookie 错误处理，新增持续中文提示。使用步骤、实际验证与剩余限制见 [1.0.1 发布说明](docs/RELEASE_1.0.1.md)。上方“未修复源码”仅描述首次 Git 基线。

> **2026-10-26 / 1.0.2：** 已修复选 4K 却落到 1080p 的问题；包内代码真实下载并合并得到 3840×2160 AV1/AAC 视频，全片解码通过。使用方法和限制见 [1.0.2 发布说明](docs/RELEASE_1.0.2.md)，其它审查缺陷仍需处理。

## 开发状态

| 阶段 | 状态 | 说明 |
|---|---|---|
| 阶段0 脚手架 | ✅ 完成 | Electron项目结构、IPC通信层、配置管理 |
| 阶段4 顶部导航 | ✅ 完成 | 标签页切换、设置弹窗、主题切换 |
| 阶段1 下载管理器 | ✅ 完成 | URL粘贴+解析+展示+下载+进度+队列 |
| 阶段2 下载设置 | ✅ 完成 | 目录/并发/速度限制 |
| 阶段3 Cookie提取 | ✅ 完成 | Chrome/Edge/Firefox多浏览器Cookie读取+DPAPI解密 |
| 阶段5 偏好设置 | ✅ 完成 | 语言/皮肤/Cookie/隐私/提示音 |
| 阶段6 代理设置 | ✅ 完成 | HTTP/HTTPS/SOCKS5代理+系统代理自动检测 |
| 阶段7 内嵌浏览器 | ✅ 完成 | webview浏览器+地址栏+媒体嗅探面板+新标签页 |
| 阶段8 视频转换器 | ✅ 完成 | MP4/MKV/MOV/AVI/MP3转换+软/硬字幕+批量队列 |
| 阶段9 一键下载 | ✅ 完成 | 预设参数(质量/格式/字幕/封面)批量下载+批量粘贴 |
| 阶段10 工具包页 | ✅ 完成 | 工具入口聚合页(8卡片全部可用) |
| 阶段11 辅助工具 | ✅ 完成 | 批量重命名/系统清理/问题诊断/显示日志/悬浮球 |
| 阶段12 授权付费 | ✅ 完成 | 免费/专业/管理员三档 + 激活码 + 每日下载限制 |

## 授权系统（阶段12）

三级授权：`free`（免费版，每日限 5 个下载）、`pro`（专业版，激活码解锁，不限次数）、`admin`（管理员，开发者自用，全部功能 + 管理员标识）。

### 发布前必做（重要）

1. **改密钥**：编辑 `src/main/license.js` 和 `tools/generate_license.js`，把两处密钥改成你自己的随机串（两文件必须一致）：
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```
2. **生成激活码**（在软件「设置→授权信息」里查看机器码）：
   ```bash
   node tools/generate_license.js admin <机器码>   # 管理员码（你自己用）
   node tools/generate_license.js pro  <机器码> 365  # 专业版激活码（发给用户，365天）
   ```

### ⚠️ 防破解的真相（务必读完）

本项目的授权是**本地验证**（HMAC 签名 + 机器码绑定 + 混淆存储），能拦住普通用户，但**防不住专业逆向**——任何在用户电脑上运行的验证逻辑理论上都能被破解（原软件加壳 + 在线验证照样被破解）。

### 在线验证（可插拔，已实现框架）

软件已内置**可插拔的在线验证**：在「设置 → 授权信息 → 在线验证服务器」填入地址即可启用（留空 = 纯本地验证）。启用后，激活和下载前都会优先请求服务器，服务器可**远程吊销 / 续期 / 改档 / 一码一机绑定**。

- **接口协议 + 参考实现**：见 `tools/server/README.md`
- **免费部署方案**：Cloudflare Workers（免费）、Vercel、腾讯云函数、任意 VPS
- **零成本起步路径**：现在留空（本地验证）→ 有付费用户后用免费云函数启用在线验证 → 规模化后再买服务器

```bash
# 本地测试服务端（零依赖）
node tools/server/verify-server.js   # 监听 8787 端口
```

## 打包

```bash
# 国内网络加镜像环境变量
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ \
ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/ \
npm run dist
```

产物在 `dist/`：`XGetClone-Setup-1.0.0.exe`（安装包）+ `dist/win-unpacked/`（免安装版）。
- 当前使用 Electron 默认图标（未配 `icon`），如需自定义请提供 `.ico` 文件
- 当前未做代码签名，Windows 首次运行会提示"未知发布者"（SmartScreen），正规发布需购买代码签名证书

## 测试

```bash
npm test        # 转换器/字幕/嗅探/工具/授权 全部单元测试
npm run test:ui # UI 冒烟测试（Electron）
```

## 快速开始

### 1. 安装依赖
```bash
npm install
```

### 2. 放置工具链
将 `yt-dlp.exe` 和 `ffmpeg/ffmpeg.exe` 放到 `resources/` 目录。
详见 `resources/README.md`。

### 3. 启动开发
```bash
npm start
```

## 技术栈
- Electron 32 + 原生 HTML/JS/CSS
- yt-dlp（下载引擎）
- ffmpeg（视频转换）
- aria2c（下载加速，可选）

## 功能
- 视频下载（支持 YouTube 等 10000+ 站点）
- 清晰度/格式选择
- 下载队列管理（暂停/恢复/移除）
- 多浏览器 Cookie 支持
- 内嵌浏览器 + 媒体嗅探（自动发现网页视频地址）
- 视频转换（MP4/MKV/MOV/AVI/MP3，软/硬字幕，批量队列）
- 一键下载（预设参数批量下载）+ 批量粘贴
- 工具包（批量重命名/系统清理/问题诊断/显示日志）
- 悬浮球（置顶小窗口控制下载）
- 酷黑/纯白主题
- 中英文界面
