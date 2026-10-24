# resources 目录说明

本目录存放 XGet Clone 依赖的开源工具链可执行文件。

## 需要放置的文件

```
resources/
├── yt-dlp.exe          # yt-dlp 下载引擎（必需）
├── aria2c.exe          # aria2 多线程下载（可选，加速）
└── ffmpeg/
    └── ffmpeg.exe      # FFmpeg 转换工具（转换功能必需）
```

## 获取方式

### yt-dlp
- 下载地址：https://github.com/yt-dlp/yt-dlp/releases
- 选择 `yt-dlp.exe`（Windows）或 `yt-dlp`（macOS/Linux）
- 放到 `resources/yt-dlp.exe`

### ffmpeg
- 下载地址：https://ffmpeg.org/download.html
- 推荐 Windows 构建：https://www.gyan.dev/ffmpeg/builds/
- 解压后取 `bin/ffmpeg.exe`，放到 `resources/ffmpeg/ffmpeg.exe`

### aria2c（可选）
- 下载地址：https://github.com/aria2/aria2/releases
- 放到 `resources/aria2c.exe`

## 开发模式 vs 打包模式

- **开发模式**（`npm start`）：从项目根目录的 `resources/` 读取
- **打包后**：从 `resources/` 打包进安装包，运行时从安装目录读取
