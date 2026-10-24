# XGet 逆向分析与洁净室重实现开发计划

> 生成时间：2026-10-22
> 分析目标：`D:\Program Files (x86)\Aigosoft\XGet`
> 方法论参照：REA (Reverse Engineer Anything) — github.com/morluto/rea

---

## 第一部分：REA 项目分析

### 1.1 项目定位

REA（Reverse Engineer Anything）是一个 **MCP 服务器 + CLI 工具集**，让 AI agent（Claude Code / Cursor / Codex 等）通过 MCP 协议调用 30+ 种逆向分析工具，在**没有源代码**的情况下分析应用功能并给出带证据的结论。

核心口号：*"See a feature you like. Understand how it works, down to the binary level."*

### 1.2 工作流程与原理

```
你的 Agent（提问）
  → REA 通过 MCP 调用分析工具（检查目标、追踪代码）
  → REA 返回带证据（Evidence）的发现
  → Agent 追问、解释行为、编写并测试实现
```

**证据导向设计**：每条结论都附带证据和局限性说明，而非纯推测。

### 1.3 集成的逆向工具（Provider）

| 类别 | 工具 |
|---|---|
| 原生静态分析 | Hopper、Ghidra、IDA、Rizin、GNU objdump |
| 动态分析 | Frida（插桩）、GDB/pwndbg、LLDB |
| Android | JADX、Apktool、adb |
| JS/Electron | Wakaru（还原可读模块） |
| 网络抓包 | mitmdump、TShark、Chrome/CDP |
| 固件 | Binwalk、Unblob |
| 其他 | WABT(WASM)、pwntools、sigrok-cli |

### 1.4 是否需要本地安装？

**是的，REA 需要本地安装才能使用。** 它是一个本地运行的工具链，不是纯文档/方法论：

```bash
# 方式一：npx 一次性运行
npx -y rea-agents@latest analyze-javascript-application /path/to/app --json

# 方式二：全局安装
npm install --global rea-agents
rea --help

# 方式三：注册到 AI agent
npx rea-agents setup
```

**但对于本次任务，无需安装 REA 本身。** 我已采用 REA 的方法论思路，通过等效手段完成了逆向分析：
- PE 头解析（识别架构、加壳）
- Qt .qm 翻译文件二进制格式解析（提取 440 条 UI 字符串 → 功能模块清单）
- 字符串提取（ASCII/UTF-16LE/UTF-8 CJK）
- 文件结构与依赖关系分析
- 用户数据目录与配置分析
- 外挂工具链版本识别

这些手段与 REA 内置的静态分析工具覆盖同类能力，足以产出功能规格。

---

## 第二部分：XGet 逆向分析结果

### 2.1 软件身份

| 属性 | 值 |
|---|---|
| 产品名 | Video Converter Pro（内部代号 XGet） |
| 开发商 | 深圳市捷豪软件有限公司（Shenzhen Jiehao Software Co., Ltd.） |
| 品牌 | Aigosoft（关联品牌 Jihosoft） |
| 数字签名 | DigiCert Trusted G4 Code Signing RSA4096 SHA384 |
| 安装目录 | `D:\Program Files (x86)\Aigosoft\XGet` |
| 用户数据 | `%LOCALAPPDATA%\Aigosoft\` |

### 2.2 技术架构

```
XGet.exe (x64 启动器，201KB，干净PE)
  └─ QPluginLoader 加载
     └─ MyUIPlugin (4.7MB，加壳/PE头破坏，核心业务逻辑)
        ├─ Qt5 框架 (Core/Gui/Widgets/Network/Sql/Svg/Xml)
        ├─ CEF 内嵌浏览器 (libcef.dll 196MB, Chromium 109)
        ├─ 外挂工具链 (data/ 目录)
        └─ cookies.dll (Cookie 提取模块)
```

**架构特征：**
- **启动器 + 插件**：XGet.exe 仅负责加载 MyUIPlugin.dll，所有业务逻辑在插件中
- **加壳保护**：MyUIPlugin 的 PE section 表被破坏，ASCII 字符串全为乱码 → 商业壳保护（与翻译文件中"检测到程序被损坏(疑似被破解)"提示吻合）
- **完整性校验**：启动器对插件做文件比对（"Check plugin: open des file failed"）

### 2.3 外挂工具链（data/ 目录）

| 文件 | 大小 | 身份识别 | 用途 |
|---|---|---|---|
| `youtubedl` / `youtubedl_x86` | 17/21MB | yt-dlp（Nuitka 编译） | 视频下载核心引擎 |
| `ytdl2` | 8MB | yt-dlp 变体 | 备用下载引擎 |
| `aria2c` | 5.1MB | aria2（开源） | 多线程下载加速 |
| `ffmpeg/` | ~100MB | FFmpeg 4.x (avcodec-58) | 视频转换/合并/处理 |
| `curl` | 3.7MB | curl | HTTP 请求 |
| `deno.7z` → deno.exe | 117MB | Deno 2.x | JS 运行时（脚本化下载） |
| `node.7z` → node.exe | 67MB | Node.js | JS 运行时 |
| `qjs.7z` → qjs.exe | 0.8MB | QuickJS | 轻量 JS 运行时 |
| `imagedl` | 10MB | 图片下载工具 | 图片批量下载 |
| `edgetts` | 12MB | edge-tts（Nuitka编译） | 微软 Edge TTS 语音合成 |
| `upgrade` | 2MB | 自研升级模块 | 版本检查/VIP同步 |
| `GetCookies` | 0.1MB | 自研Cookie提取 | 浏览器Cookie读取 |
| `checkbrowser.exe` | 0.07MB | 自研 | 浏览器进程检测 |
| `RestartBrowser.exe` | 0.06MB | 自研 | 强制重启浏览器 |
| `7z.exe` / `7z.dll` | 1MB | 7-Zip | 解压框架包 |
| `success` | 45KB | 二进制数据 | 下载成功资源 |

**框架包（%LOCALAPPDATA%\Aigosoft\Frameworks\，按需下载）：**
- `Framework-CEFChromium-109.0.5414.120.7z` (86MB) — CEF 浏览器组件
- `Framework-Qt596-x64.7z` (19MB) — Qt 运行时
- `Framework-ffmpeg-x64.7z` (25MB) — FFmpeg 组件

### 2.4 后端 API（从 upgrade 二进制提取）

| URL | 用途 |
|---|---|
| `https://www.aigosoft.com/O-M/_SCF/Ver3/check_installcount.php` | 安装计数 |
| `https://www.aigosoft.com/O-M/_SCF/Ver3/check_runcount.php` | 运行计数 |
| `https://www.aigosoft.com/apps/program_configs/` | 程序配置拉取 |
| `Aigosoft-VIPData:` | VIP 数据标识 |
| `aigosoft-offline-syncdata` | 离线同步数据 |

### 2.5 支持的网站

**国际站点（supported 文件，36个）：** YouTube、Vimeo、Twitter/X、Facebook、Instagram、Twitch、Reddit、TikTok、Dailymotion、SoundCloud、NicoNico、VK、Pinterest、LinkedIn 等

**国内站点（excluded 文件，30个，标注为"不直接支持需浏览器嗅探"）：** B站、优酷、土豆、知乎、AcFun、抖音、快手、小红书、微博、爱奇艺、腾讯视频、西瓜视频、头条、央视网等

### 2.6 用户数据结构

```
%LOCALAPPDATA%\Aigosoft\
├── Frameworks\          # 按需下载的框架包（CEF/Qt/FFmpeg）
└── cookies\             # 浏览器 Cookie 缓存
    ├── chrome_cookies.db / chrome_cookies2.db
    ├── chrome_LocalState
    ├── edge_cookies_old.db / edge_LocalState
    ├── firefox_cookies.db
    └── mychrome_cookies_old.db / mychrome_LocalState
```

### 2.7 反破解机制

1. **MyUIPlugin 加壳**：PE 头破坏，静态分析受阻
2. **插件完整性校验**：启动器比对插件文件（des/src 文件校验）
3. **运行时检测**："检测到当前程序被损坏(疑似被破解)"
4. **在线验证**：VIP 数据同步、安装/运行计数

---

## 第三部分：功能模块清单

通过解析 Qt 翻译文件（Lang_ZH.qm → 440 条翻译，33 个 UI 类），识别出以下功能模块：

### 模块总览

| # | 模块 | UI 类 | 功能描述 | 优先级 |
|---|---|---|---|---|
| M1 | 下载管理器 | DLManagerWidget, DLItemWidget, DLListWidget, FinishedItemWidget, CheckQURLItem, YoutobeDownloadObj | URL粘贴→解析→选清晰度→下载→队列管理 | **P0 核心** |
| M2 | 内嵌浏览器 | BrowserMainWidget, QCefWebPageWidget | CEF浏览器、网页视频嗅探、网站快捷入口 | P1 |
| M3 | 清晰度/格式选择 | SelectQualityWidget, SelectChannelWidget, SQualityItem, HDquality | 清晰度/音轨/字幕/封面选择 | **P0 核心** |
| M4 | 一键下载模式 | OneClickDownloadSettingWidget | 预设参数批量下载 | P1 |
| M5 | 视频转换器 | VideoConverterWidget, VideoItemWidget | 格式转换(MP4/MKV/AVI/MOV/MP3)、字幕嵌入 | P1 |
| M6 | 下载设置 | DownloadPathSettingWidget, DownloadPartSetWidget | 下载/缓存目录、分段下载、MP3转换 | **P0 核心** |
| M7 | 偏好设置 | PreferencesWidget | 语言/皮肤/Cookie/更新/隐私/提示音等 | P1 |
| M8 | 代理设置 | ProxySettingWidget | HTTP/HTTPS/SOCKS5代理 | P1 |
| M9 | 批量重命名 | BatchRenameWidget | 文件名批量修改(添加/移除/替换/索引) | P2 |
| M10 | 系统清理 | CleanWidget | 日志/回收站/临时文件/缓存清理 | P2 |
| M11 | 诊断工具 | DiagnosisBugsWidget, DisplayLogsWidget | 问题排查、日志导出/显示 | P2 |
| M12 | 工具包首页 | ToolKitManagerWidget, ToolKitItemWidget | 工具入口聚合页 | P1 |
| M13 | 顶部导航 | TuBeTopWidget, TuBeMainWidget | 标签页/菜单/悬浮窗/快捷方式 | **P0 核心** |
| M14 | 悬浮球 | ThumderFloatBall | 桌面悬浮窗控制下载 | P2 |
| M15 | Cookie 提取 | cookies.dll, GetCookies | 多浏览器Cookie读取 | **P0 核心** |
| M16 | 升级/同步 | upgrade 二进制 | 版本检查、配置拉取 | P2 |
| M17 | 欢迎页/授权 | WelcomeWidget | 免费版/专业版对比、注册激活 | **排除** |
| M18 | 下载次数限制 | WelcomeWidget | 每日下载配额控制 | **排除** |

### 各模块功能详解

#### M1 下载管理器（核心）

**功能点（从翻译字符串提取）：**
- 粘贴 URL（剪贴板检测 + 手动粘贴）
- URL 解析（调用 youtubedl/yt-dlp）
- 单个视频 vs 播放列表选择
- 下载状态管理：等待→分析中→下载中→合并→已完成 / 失败
- 队列操作：暂停/恢复/移除单个、暂停全部/恢复全部/移除全部
- 强制暂停（合并/复制阶段警告）
- 失败重试（1分钟后自动重试，无人值守模式）
- 下载速度显示与总速度
- 今日下载计数 / 总计下载计数
- 同时下载数量设置
- 速度限制（1/2/4/8/50/100 Mbps / 无限制）
- 多线程下载
- 下载完成后动作：关机/重启电脑/无操作
- 退出确认（有任务运行时提示）
- 字幕下载（SRT 格式）
- AI 字幕生成（字幕下载失败时）
- 音视频流合并
- 分段处理（按时间戳分段）
- 传输到手机
- 右键菜单：复制URL、打开目录、播放、移除

#### M3 清晰度/格式选择（核心）

**功能点：**
- 清晰度：8K / 4K / 2K / HD / 音频 / 原始格式
- 格式转换：下载后转 MP4 / MP3
- 音轨选择：原始音频 / 多音轨选择
- 字幕语言：中/英/法/德/日/韩/西/自动生成/所有可用
- 封面下载
- 仅下载字幕选项

#### M15 Cookie 提取（核心）

**功能点：**
- 支持浏览器：Chrome、Edge、Firefox、360安全/极速/极速X、Brave、Opera、QQ、搜狗、Safari、Vivaldi、Chromium
- Cookie 存储到 `%LOCALAPPDATA%\Aigosoft\cookies\` (SQLite)
- 浏览器授权流程（可能需要输入开机密码）
- 浏览器进程检测与强制重启
- 隐私模式（不读取 Cookie）

---

## 第四部分：洁净室重实现开发计划

### 4.1 方法论说明

**洁净室重实现（Clean-room Reimplementation）** 的核心原则：

1. **不反编译、不复制原代码** — 仅通过行为观察和接口分析编写功能规格
2. **规格先行** — 逆向分析产出功能规格文档（已完成上述分析）
3. **独立实现** — 由开发者基于规格从零实现，不参照原二进制代码
4. **合法使用开源组件** — 原软件外挂的 yt-dlp/ffmpeg/aria2c 均为开源工具，可合法直接使用

**本项目的具体做法：**
- 逆向分析阶段（已完成）：通过翻译文件、PE分析、字符串提取、文件结构分析得到功能规格
- 重实现阶段：用现代技术栈从零构建 UI 和业务逻辑，底层调用合法开源工具
- **不触碰**：不脱壳 MyUIPlugin、不反编译核心业务代码、不复制任何原二进制

### 4.2 排除项

| 排除功能 | 原因 | 备注 |
|---|---|---|
| 付费/VIP 功能 | 用户明确排除 | 可后期逆向，优先级低 |
| 下载次数限制 | 用户明确排除 | 免费版每日5个限制等，重实现版不限 |
| 在线激活/注册 | 随付费功能排除 | 无需账号系统 |

### 4.3 技术选型建议

| 方案 | 优势 | 劣势 |
|---|---|---|
| **A. Electron + 原生Web技术**（推荐） | 用户已有Electron经验(OPC Workbench)；Web UI对新手友好；Node.js child_process管理工具链成熟；跨平台 | 内存占用较高 |
| B. Python + PyQt | 接近原架构；Python生态丰富 | UI开发对新手门槛较高；打包复杂 |
| C. Tauri + Web前端 | 轻量；Rust后端性能好 | 用户不熟悉Rust |

**推荐方案 A：Electron + 原生 HTML/JS/CSS**

理由：
1. 用户已有 OPC Workbench（Electron+Express+SQLite）开发经验
2. 符合用户"简洁实用、自包含单文件"偏好
3. Node.js 的 `child_process` 完美胜任管理 yt-dlp/ffmpeg/aria2c 子进程
4. 可复用用户熟悉的 HTML/CSS/JS 技术栈
5. 跨平台（未来可扩展 macOS/Linux）

### 4.4 开源工具依赖

| 工具 | 用途 | 获取方式 |
|---|---|---|
| yt-dlp | 视频下载核心引擎 | `pip install yt-dlp` 或下载独立可执行文件 |
| ffmpeg | 视频转换/合并 | 官网下载 |
| aria2c | 多线程下载加速 | 官网下载 |

### 4.5 分阶段开发计划

#### 阶段 0：项目脚手架（预计 1-2 天）

| 任务 | 技术要点 |
|---|---|
| 创建 Electron 项目结构 | main.js / preload.js / renderer / 数据目录 |
| 搭建基础窗口框架 | 主窗口、标签页切换（下载/浏览器/转换/工具包） |
| 配置 IPC 通信层 | 渲染进程 ↔ 主进程（下载任务管理） |
| 集成第三方工具 | 打包 yt-dlp/ffmpeg/aria2c 到 resources/ |
| 数据目录设计 | `%LOCALAPPDATA%/XGetClone/` 配置/缓存/下载 |

#### 阶段 1：下载管理器核心（P0，预计 3-5 天）

| 任务 | 技术要点 |
|---|---|
| URL 粘贴与剪贴板监听 | `clipboard` API + 剪贴板变化检测 |
| URL 解析（调用 yt-dlp） | `child_process.execFile('yt-dlp', ['--dump-json', url])` |
| 解析结果展示 | 标题/缩略图/时长/清晰度列表 |
| 清晰度/格式选择 UI | 下拉选择 + 音轨/字幕选项 |
| 下载执行 | `yt-dlp` 子进程 + 进度解析（stdout 正则） |
| 下载队列管理 | 任务状态机：waiting→analyzing→downloading→merging→done/failed |
| 暂停/恢复/移除 | 子进程管理（SIGTERM/SIGKILL） |
| 进度条与速度显示 | 解析 yt-dlp 进度输出 → 实时更新 UI |
| 下载列表 UI | 进行中/已完成 分组显示 |

#### 阶段 2：下载设置与配置（P0，预计 1-2 天）

| 任务 | 技术要点 |
|---|---|
| 下载目录/缓存目录设置 | 文件选择对话框 + 路径持久化 |
| 同时下载数量配置 | 队列并发控制 |
| 速度限制 | yt-dlp `--limit-rate` 参数 |
| 下载完成后动作 | 关机/重启（系统命令） |
| 失败重试机制 | 定时器 + 重试队列 |
| 配置持久化 | JSON 配置文件（electron-store 或自实现） |

#### 阶段 3：Cookie 提取（P0，预计 2-3 天）

| 任务 | 技术要点 |
|---|---|
| Chrome Cookie 读取 | 读取 `%LOCALAPPDATA%\Google\Chrome\User Data\*\Cookies` (SQLite) |
| Cookie 解密 | DPAPI 解密（Chrome v10+ AES-GCM） |
| Edge Cookie 读取 | 同 Chrome，路径不同 |
| Firefox Cookie 读取 | `cookies.sqlite` (明文，无需解密) |
| Cookie 传递给 yt-dlp | `--cookies` 参数或 `--cookies-from-browser` |
| 浏览器进程检测 | 遍历进程列表 |

#### 阶段 4：顶部导航与主框架（P0，预计 1 天）

| 任务 | 技术要点 |
|---|---|
| 顶部菜单栏 | 下载器/浏览器/转换/工具包 标签切换 |
| 设置菜单 | 偏好设置/代理设置/导出日志/语言 |
| 帮助菜单 | 检查更新/联系我们/访问主页 |

#### 阶段 5：偏好设置（P1，预计 1-2 天）

| 任务 | 技术要点 |
|---|---|
| 显示语言切换 | 中/英 i18n（JSON 语言包） |
| 界面皮肤 | 酷黑/纯白 CSS 主题 |
| 自动检测更新 | 版本对比 + 更新提示 |
| 隐私模式 | 禁用 Cookie 读取 |
| 提示音 | 下载完成音频提示 |
| 优先 MP4 格式 | yt-dlp `--format-sort` 参数 |
| 音频转 MP3 | 下载后 ffmpeg 转换 |
| 视频转 MP4 | 下载后 ffmpeg 转换 |
| AI 字幕生成 | 字幕失败时调用 TTS/字幕API（可选） |

#### 阶段 6：代理设置（P1，预计 0.5 天）

| 任务 | 技术要点 |
|---|---|
| 代理类型选择 | HTTP/HTTPS/SOCKS5 |
| 读取系统代理 | 自动填充 IP/端口 |
| 代理传递 | yt-dlp `--proxy` 参数 / aria2c `--all-proxy` |

#### 阶段 7：内嵌浏览器（P1，预计 2-3 天）

| 任务 | 技术要点 |
|---|---|
| 集成 CEF 或 Electron BrowserView | BrowserView 轻量方案（无需 CEF） |
| 网页视频嗅探 | 拦截网络请求，识别视频流 URL |
| 新标签页 | 网站快捷入口（YouTube/B站等） |
| 浏览器组件按需加载 | 首次使用提示安装 |

#### 阶段 8：视频转换器（P1，预计 2 天）

| 任务 | 技术要点 |
|---|---|
| 添加视频/目录 | 文件/文件夹选择 |
| 输出格式选择 | MP4/MKV/AVI/MOV/MP3 |
| ffmpeg 转换 | `ffmpeg -i input -c:v ... output` |
| 字幕嵌入 | 硬字幕(Burn-In)/软字幕(Softcode) |
| 批量转换 | 队列管理 |
| 显卡加速 | ffmpeg `-hwaccel` 参数 |

#### 阶段 9：一键下载模式（P1，预计 1 天）

| 任务 | 技术要点 |
|---|---|
| 预设参数配置 | 清晰度/格式/字幕/封面 默认值 |
| 批量粘贴 URL | 多行输入 → 批量解析下载 |
| 文件名添加索引 | 播放列表序号 |

#### 阶段 10：工具包页面（P1，预计 0.5 天）

| 任务 | 技术要点 |
|---|---|
| 工具入口聚合页 | 卡片式布局 |
| 工具列表 | 修改文件名/清理垃圾/视频转换/诊断/日志 |

#### 阶段 11：辅助工具（P2，预计 3-4 天）

| 任务 | 技术要点 |
|---|---|
| 批量重命名 | 文件遍历 + 正则替换 + 文件系统操作 |
| 系统清理 | 扫描临时文件/回收站/缓存 → 清理 |
| 诊断工具 | 版本检查/浏览器状态/代理检测/日志导出 |
| 悬浮球 | 置顶小窗口 + 下载控制 |
| 日志显示 | 实时日志面板 |

#### 阶段 12（可选）：付费功能与下载限制逆向

| 任务 | 说明 |
|---|---|
| VIP 功能机制分析 | 逆向 upgrade 二进制的 VIP 同步逻辑 |
| 下载次数限制机制 | 逆向计数存储与校验逻辑 |
| 注册/激活流程 | 分析激活码验证逻辑 |

> 此阶段为可选项，用户表示优先级不高，可在主体功能完成后视需要推进。

### 4.6 实施顺序总览

```
阶段0 脚手架
  ↓
阶段1 下载管理器核心 ←── 阶段3 Cookie提取（并行）
  ↓                          ↓
阶段2 下载设置 ←─────────────┘
  ↓
阶段4 顶部导航
  ↓
阶段5 偏好设置 ←── 阶段6 代理设置（并行）
  ↓
阶段7 内嵌浏览器 ←── 阶段8 视频转换器（并行）
  ↓
阶段9 一键下载 ←── 阶段10 工具包页面（并行）
  ↓
阶段11 辅助工具
  ↓
阶段12（可选）付费功能逆向
```

### 4.7 项目目录结构建议

```
XGetClone/
├── package.json
├── main.js                    # Electron 主进程
├── preload.js                 # 预加载脚本（IPC桥接）
├── src/
│   ├── renderer/              # 渲染进程（UI）
│   │   ├── index.html
│   │   ├── css/
│   │   │   ├── style.css      # 主样式
│   │   │   ├── dark.css       # 酷黑主题
│   │   │   └── light.css      # 纯白主题
│   │   ├── js/
│   │   │   ├── app.js         # 应用入口
│   │   │   ├── downloader.js  # 下载管理 UI
│   │   │   ├── browser.js     # 浏览器模块
│   │   │   ├── converter.js   # 视频转换 UI
│   │   │   ├── toolkit.js     # 工具包 UI
│   │   │   └── i18n.js        # 国际化
│   │   └── assets/            # 图标/图片
│   ├── main/                  # 主进程模块
│   │   ├── downloader.js      # 下载引擎（yt-dlp管理）
│   │   ├── cookies.js         # Cookie 提取
│   │   ├── converter.js       # FFmpeg 转换
│   │   ├── config.js          # 配置管理
│   │   └── proxy.js           # 代理管理
│   └── i18n/
│       ├── zh.json            # 简体中文
│       └── en.json            # English
├── resources/
│   ├── yt-dlp.exe             # 下载引擎
│   ├── ffmpeg/                # FFmpeg 工具
│   └── aria2c.exe             # 下载加速
└── data/                      # 用户数据（运行时生成）
    ├── config.json
    ├── cookies/
    └── cache/
```

---

## 附录：逆向分析方法记录

本次分析使用的工具脚本保存在 `analysis/` 目录：

| 脚本 | 用途 |
|---|---|
| `qm_parse.py` | Qt .qm 翻译文件二进制格式解析器（支持 zlib 压缩、空翻译标记、UTF-16BE） |
| `strings_extract.py` | 二进制字符串提取（ASCII/UTF-16LE/UTF-8 CJK） |
| `pe_info.py` | PE 头解析（架构、section 表、加壳识别） |
| `qm_blocks.py` | QM 文件块结构调试 |
| `qm_hex.py` | QM 文件十六进制转储 |
| `grep_strings.py` | 字符串分类筛选（URL/进程/配置/注册表/API） |

提取的原始数据：
- `lang_zh_parsed.json` — 440 条翻译条目（context/source/translation）
- `lang_entries.txt` — 翻译条目可读格式
- `xget_exe_strings.json` — XGet.exe 字符串
- `myuiplugin_strings.json` — MyUIPlugin 字符串（加壳，均为乱码）
