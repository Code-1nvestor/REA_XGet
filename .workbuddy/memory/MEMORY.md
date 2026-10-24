# 项目长期记忆 — REA_XGet

## 项目定位
对 Aigosoft XGet（Video Converter Pro）进行洁净室重实现（Clean-room Reimplementation）。
原软件位于 `D:\Program Files (x86)\Aigosoft\XGet`，开发商为深圳捷豪软件(Jihosoft/Aigosoft)。

## 技术决策
- 技术栈：Electron + 原生 HTML/JS/CSS（用户已有 OPC Workbench 的 Electron 经验）
- 底层工具：合法使用开源 yt-dlp / ffmpeg / aria2c
- 排除项：付费/VIP功能 + 下载次数限制（用户明确排除，可选最后逆向）

## 原软件架构关键事实
- XGet.exe 是干净启动器，通过 QPluginLoader 加载 MyUIPlugin.dll
- MyUIPlugin 加壳（PE头破坏），核心业务逻辑无法静态分析
- 440条翻译提取自 Lang_ZH.qm，对应33个UI类，归纳为18个功能模块
- 外挂工具在 data/ 目录，用户数据在 %LOCALAPPDATA%/Aigosoft/
- 后端API：aigosoft.com/O-M/_SCF/Ver3/

## 开发计划
- 13个阶段（阶段0脚手架 → 阶段12可选付费逆向）
- P0核心：下载管理器、清晰度选择、下载设置、Cookie提取、顶部导航
- P1：内嵌浏览器、视频转换器、一键下载、偏好/代理设置、工具包页
- P2：批量重命名、系统清理、诊断工具、悬浮球
- 完整文档：`XGet_逆向分析与重实现开发计划.md`

## 当前进度（2026-10-23）
已完成：阶段0-12 全部（含授权付费 + 打包）
- 授权：免费/专业/管理员三档，HMAC激活码+机器码绑定，免费版每日5次下载+清晰度≤1080P
- 打包：electron-builder → dist/XGetClone-Setup-1.0.0.exe
主体功能全部重实现完毕，含授权系统和安装包。

## 代码结构
```
main.js                  主进程：窗口/IPC/yt-dlp下载/转换调度/嗅探/授权/悬浮球
preload.js               contextBridge 暴露 api.{config,clipboard,shell,ytdlp,download,tools,cookies,converter,browser,floatball,license}
src/main/cookies.js      浏览器检测（Cookie读取走 yt-dlp --cookies-from-browser）
src/main/converter.js    ffmpeg封装（probe/convert/cancel/scan）
src/main/browser.js      webview媒体嗅探（webRequest.onResponseStarted）
src/main/tools.js        辅助工具（重命名/清理/诊断/日志）
src/main/license.js      授权/付费（机器码+HMAC激活码+每日限制）
src/renderer/index.html  单文件UI（内联CSS）
src/renderer/newtab.html 浏览器新标签页（站点快捷入口）
src/renderer/floatball.html 悬浮球窗口
src/renderer/js/{app,browser,converter,toolkit,tools}.js
tools/generate_license.js 激活码生成工具（开发者自用，不进安装包）
tests/{test_converter,test_subtitle,test_sniffer,test_tools,test_license,smoke}.js
resources/{yt-dlp.exe, ffmpeg/{ffmpeg,ffprobe}.exe}
```

## 关键决策（重要）
- Cookie 读取用 yt-dlp `--cookies-from-browser`，不用 better-sqlite3（避免原生模块编译/打包难题）
- 授权是本地验证（HMAC+机器码+混淆），拦普通用户防不住专业逆向，真收费需服务端在线验证
- 在线验证做成「可插拔」：config.licenseServer 留空=纯本地，填上=在线（可远程吊销/续期/改档）
- 参考服务端在 tools/server/（纯Node零依赖版 + Cloudflare Worker版）
- 发布前必须改 license.js 和 generate_license.js 里的密钥（两处一致），以及服务端 ADMIN_KEY

## 运行要点（重要）
- WorkBuddy 环境有 `ELECTRON_RUN_AS_NODE=1`，启动前必须 `unset`，否则 Electron 退化为 Node（require('electron') 返回字符串）
- 沙箱 GPU 崩溃：必须加 `--disable-gpu --no-sandbox`
- 启动方式：`npm start` / 双击 `start.bat`
- 冒烟测试须 require 真实 main.js，否则 IPC handler 缺失导致误报

## 逆向分析资产
- 分析脚本：`analysis/` 目录（qm_parse.py 等6个脚本）
- 提取数据：lang_zh_parsed.json(440条翻译)、各二进制字符串提取结果
