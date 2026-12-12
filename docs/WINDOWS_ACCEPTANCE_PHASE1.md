# 第一阶段 Windows 本地验收

适用于 `codex/phase1-stability`，代码基线为 `main` 的 `4d7da7a`。本轮只验收开发分支，保持现有 1.0.2 安装和日常配置不变。**本机通过并记录结果后，才可合并 main。**

## 1. 新建测试副本

使用 Windows 10/11 x64、普通用户 PowerShell、Git、Node.js 24 LTS 和本地 NTFS 磁盘。选择较短的工作路径并留出数 GB 空间。以下步骤会联网克隆仓库和安装开发依赖。请在空闲的父目录执行，使用新的副本，避免 `npm ci` 重建日常工作区的依赖。

```powershell
git clone --branch codex/phase1-stability --single-branch https://github.com/Code-1nvestor/REA_XGet.git REA_XGet-phase1
Set-Location .\REA_XGet-phase1
git status --short --branch
git rev-parse HEAD
node --version
npm.cmd ci
node .\node_modules\electron\install.js
node -p "require('electron/package.json').version"
```

确认分支为 `codex/phase1-stability`，工作区干净，记录这次的完整提交号。Electron 应为 `45.7.0`。出现错误先停止该步骤，保留错误信息，不关闭沙箱。

## 2. 恢复四个工具

仓库不含 EXE。下例从已验收的 1.0.2 安装目录读取，路径不同可修改第一行。也可使用保留的 `dist\1.0.2\win-unpacked\resources\resources`。仅复制工具，不复制配置、浏览器数据、授权、旧程序或安装包。

```powershell
$tools = 'E:\Program Files\XGet Clone 1.0.2\resources\resources'
New-Item -ItemType Directory -Path .\resources\ffmpeg -Force | Out-Null
foreach ($file in @('node.exe', 'yt-dlp.exe', 'ffmpeg\ffmpeg.exe', 'ffmpeg\ffprobe.exe')) {
    $source = Join-Path $tools $file
    $target = Join-Path '.\resources' $file
    if (-not (Test-Path -LiteralPath $target)) {
        Copy-Item -LiteralPath $source -Destination $target -ErrorAction Stop
    }
}
npm.cmd run verify:toolchain
```

四项应全部显示 `OK`，退出码为 0。只缺 `node.exe` 时可运行 `npm.cmd run prepare:runtime` 后重新核验。若有 `MISSING OR CHANGED`，先向原设备取回与 [工具清单](../resources/toolchain-manifest.json) 一致的文件。不要为通过测试而修改哈希。

## 3. 自动检查

以下检查在独立目录生成短视频、进行本机回环传输和模拟异常退出。界面检查会短暂启动测试窗口。无需网站账号、浏览器 Cookie 或授权服务器。不要运行旧的 `npm test`，它还会启动验证服务并写入授权数据。

```powershell
foreach ($suite in @('test:stability', 'test:format-engine', 'test:parse-ui', 'test:ui')) {
    npm.cmd run $suite
    if ($LASTEXITCODE -ne 0) { throw "检查未通过 $suite" }
}
git status --short --branch
```

- 稳定性测试当前 84 项，画质引擎 7 项。应无失败、取消、跳过。回环服务只监听 127.0.0.1 的临时端口。
- 解析界面应输出 `PASS UI`。其中一次通信失败是测试主动模拟的。
- 冒烟检查应显示 `webview`、`tasks` 为真，悬浮球使窗口数从 1 增到 2，最终结论为通过。
- 如出现“任务记录不可用”或“部分任务未恢复”，记下提示并判定持久化尚未通过。不要删除数据库后重测来代替故障记录。

## 4. 生成无个人内容的手工样本

在同一 PowerShell 窗口执行。脚本只在新的随机目录生成媒体和两个短文本，用来模拟重名。生成过程占用一些 CPU 和磁盘。末尾打印出目录和原文件指纹，后续复核时保留该窗口。

```powershell
$case = Join-Path $PWD ('.tmp_test\sample-' + [guid]::NewGuid().ToString('N'))
$rename = Join-Path $case 'rename'
$media = Join-Path $case 'media'
New-Item -ItemType Directory -Path $rename, $media | Out-Null
Set-Content -LiteralPath (Join-Path $rename '01_A.txt') -Value 'first'
Set-Content -LiteralPath (Join-Path $rename '02_A.txt') -Value 'second'
$source = Join-Path $media '示例 A.mp4'
& .\resources\ffmpeg\ffmpeg.exe -nostdin -n -v error -f lavfi -i 'testsrc2=size=1280x720:rate=25:duration=45' -f lavfi -i 'sine=duration=45' -c:v libx264 -preset ultrafast -c:a aac $source
if ($LASTEXITCODE -ne 0) { throw '生成测试片失败' }
Copy-Item -LiteralPath $source -Destination (Join-Path $media '示例 B.mp4')
Copy-Item -LiteralPath $source -Destination (Join-Path $media '示例 C.mp4')
$before = (Get-FileHash -LiteralPath $source).Hash
$case
$before
```

另开 PowerShell，进入同一仓库目录后运行以下命令。每次复验都用同一入口。

```powershell
npm.cmd run accept:phase1
```

这个入口先核验工具，然后输出验收主进程 PID。测试配置及数据库位于 `.tmp_test\phase1\profile\XGetClone`，默认下载目录为 `.tmp_test\phase1\downloads\XGetClone`。同一副本重启时会复用该配置。不要用日常启动方式代替。**隔离配置无法隔离系统回收站、外部浏览器或手动选择的文件**，请仅使用上述样本，保持 Cookie 和在线验证关闭，不执行系统回收站清理。

## 5. 逐项验收

| 操作 | 通过标志 |
| --- | --- |
| 在工具包中选择批量重命名，选择样本的 `rename` 目录并预览去除数字索引 | 两个目标均为 `A.txt`，提示冲突且不能执行。原文件内容仍各为 first、second。换成添加前缀并重新预览，可正常改名 |
| 设置并发为 1，在转换页添加 `media` 目录，输出保持源目录、格式 MP4，全部开始 | 最多一项转换，另外两项等待。暂停正在转换的一项，下一项可以开始。全部停止后没有排队项自行启动。恢复后按原参数重新编码 |
| 完成同格式转换，再检查源文件 | 存在 `示例 A (1).mp4` 等新文件。首个终端运行 `(Get-FileHash -LiteralPath $source).Hash -eq $before` 返回 `True`。新文件可播放且有声音 |
| 另用样本检查 MP3、MKV、MOV、AVI 和软硬字幕，必要时移除已完成的列表项再添加 | 打开目录定位正确，已完成文件不因移除而消失。音频可听，字幕按格式和选择生效。仅用无个人信息的字幕副本 |
| 再次添加三段样本，设置并发为 2，开始后调为 1 | 已运行项可以正常结束，活动数降到上限以下才会补位。下载和转换共享名额 |
| 暂停队列中的一项，暂时改动对应样本的文件名，再恢复该任务 | 任务明确失败。恢复样本原名，点击重试后只有原任务继续，列表不重复 |
| 保持一项运行、一项排队，记录 PID。先正常退出和重开，再在单独一轮测试中用任务管理器“详细信息”核对该测试 PID 与命令行，仅结束验收进程树 | 重启后原运行项、等待项变为已暂停，未自动访问网络。完成项、失败项保留，移除项不再出现。点击恢复后可以继续。不要按进程名批量终止其它程序 |
| 保持悬浮球，关闭主窗口后点击球体，再切换主题、进入浏览器并点击主页 | 主窗口可重开，四个页面仍可用。主页显示站点入口。诊断能读到 yt-dlp 版本，不改动下载目录中的已有文件 |
| 打开清理界面只查看分类，取消确认 | 临时文件范围标为 XGet 遗留文件，系统回收站独立列出。取消不删除内容 |

若有获准下载、无需登录的测试链接，可额外做真实站点验收。它会联网、占用磁盘并使用隔离配置中的免费额度。用普通解析、一键及批量入口分别检查画质、音频、字幕、合并阶段、暂停与重试。并发为 1 时同时排入转换任务，观察总活动数。悬浮球暂停全部下载后，等待下载也应保持暂停。只有成品检查结束才显示 100%。使用“打开目录”定位实际成品，可用以下命令复核。

```powershell
$file = Read-Host '输入本次下载的完整文件路径，不加引号'
& .\resources\ffmpeg\ffprobe.exe -v error -show_entries 'format=duration,size:stream=codec_type,codec_name,width,height' -of json -i $file
```

视频应有音视频双轨、正时长，指定高度必须精确匹配。仅音频检查音轨，转 MP3 应为 MP3 编码，仅字幕检查非空字幕文件。普通暂停会尽可能复用分片，能否续传取决于站点。异常退出时若留下写入标记，新任务会另建工作目录，磁盘上可能留有 `.xget-download-*` 或 `.xget-convert-*`。保留现场，不将残留文件视为已完成。

## 6. 记录与合并条件

在 [项目进度](PROJECT_STATUS.md) 顶部追加实际结果。记录日期、完整提交号、Windows 版本、工具校验、四组自动检查、手工通过项、未测项、复现步骤、出错编号和残留子进程情况。若仅跑完自动检查，请明确写“手工验收待完成”。不提交媒体、数据库、Cookie、授权信息、带令牌的链接、个人路径或原始日志。

本地验收未通过时继续在开发分支修复。通过后复核待合并代码与验收提交一致，再办理合并。本阶段保留原安装、安装包和版本标签。
