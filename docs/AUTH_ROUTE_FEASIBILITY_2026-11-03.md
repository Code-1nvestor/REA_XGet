# 原版 XGet 授权方式与 REA 无扩展路线可行性

日期：2026-11-03（Asia/Shanghai）。本报告补充同日功能对照：本次检查的是实现路线，不是再次比较按钮数量。仅只读分析原版随包文件、REA 源码和公开技术资料，没有读取真实 Cookie、用户配置、浏览记录或下载记录，没有运行原版 Cookie 提取助手，没有改程序代码。

后续更新：同日已按用户授权开展首轮真实验证，见 [实际结果与路线决定](AUTH_ROUTE_VALIDATION_2026-11-03.md)。原版确实启动本机 GetCookies 和 yt-dlp 系列下载器，但五分钟内未完成解析；REA 期间掉线，经用户手动重连后解析与实际下载通过。暂不替换当前路线。下文保留此前静态分析的证据边界。

**结论**

可以研究并借鉴原版，但“原版完全不用浏览器扩展”不成立：其安装目录实际包含 GetCookies 1.0.8 扩展，同时带有本机 Cookie 辅助组件。合理推断是它准备了多条授权路线；仅凭静态文件无法确认某次点击解析实际走了哪条，也无法证明它在当前 Chrome 上始终无需扩展即可复用登录状态。

REA 的扩展只负责提供 YouTube 登录状态，实际解析和下载由 yt-dlp 完成，随包 Node 为相关脚本提供运行环境。扩展不能保证所有链接解析成功；解析器变化、网站验证、网络、视频权限等仍影响结果。

**本次查到的原版证据**

| 文件/观察 | 确认事实 | 可以推断与不能推断的部分 |
| --- | --- | --- |
| `D:\Program Files (x86)\Aigosoft\XGet\data\GetCookies.zip` | 包内 manifest 为 GetCookies 1.0.8 / Manifest V3；有 cookies、webRequest 等权限及广泛网站权限 | 确认原版提供扩展路线；不证明用户已安装或每次解析都用它 |
| 压缩包 `modules/get_all_cookies.mjs`、`cookie_format.mjs` | 调用 Chrome Cookie API，支持转换为 Netscape Cookie 文件格式 | 可借鉴格式与授权流程；不是独有的解析算法 |
| 压缩包 `background.mjs`、`popup.mjs` | 包含观察 YouTube 播放请求、收集 PO Token，以及由用户操作导出/复制相关信息的逻辑 | 与 REA 当前仅传 Cookie 的扩展有实质差异；未运行验证，更不等于永久有效的自动适配方案 |
| `cookies.dll` | 静态字符串中存在 `CryptUnprotectData` 与 `GetCookies` | 有 Windows 数据解密/Cookie 辅助线索；仅凭这些不足以确认完整算法、现代 Chrome 兼容性或是否实际被调用 |
| `data\ChromiumAppbound` | 文件存在；静态字符串有 `app_bound_encrypted_key`、Chrome/Edge 相关名称 | 很可能是应对 Chromium 应用绑定加密的辅助组件；没有运行，不承诺其实际权限需求、安全性或成功率 |
| `data\GetCookies`、`RestartBrowser.exe`、`checkbrowser.exe` 与上一轮界面 | 有本机辅助程序，界面也有重启浏览器提示 | 支持存在本机读取/浏览器重启辅助路线的判断；不能把“可重启读取”说成“Chrome 常开、无扩展仍可读取” |
| 根目录 `youtubedl`、`youtubedl_x86`，以及 `data\ytdl2`、Node/Deno/QuickJS 压缩包 | 多个下载器/运行时文件存在，部分二进制并非标准可直接解析的 PE 头 | 与多引擎架构吻合；旧分析把它们识别为 yt-dlp 系列，本轮静态字符串未独立确认其当前版本和内部调用链 |

原版扩展源码含有将 PO Token 写控制台的语句。若借鉴，应重新设计为按站点、按任务、最小权限的传递方式，不照搬凭证日志或全站权限。这里检查的是随包静态代码，未读取或产生真实 Token。

**REA 已有的路线和实际缺口**

- `src/main/ytdlp.js:74-87` 统一组装运行环境与 Cookie 参数；有临时 Cookie 文件时传给 yt-dlp，否则仍可走 `--cookies-from-browser`。因此“去掉扩展就完全不能解析”是错误描述。
- 1.0.2 已有关闭 Chrome 后的解析验收；1.0.2 发布记录也保存了指定视频的 4K 下载结果。1.0.3 新增实时扩展，是为满足 Chrome 保持运行、登录状态可及时提供的要求，并非用扩展代替解析器。
- `resources/chrome-extension/background.js:104-122` 主要按需读取 YouTube Cookie；当前未实现原版扩展中观察播放请求和提供 PO Token 的对应流程。
- REA 已有内嵌浏览器和独立会话，但没有完整打通该会话的登录状态、所需请求上下文与 yt-dlp 下载。能显示网页不等于账号能登录、验证能完成、下载能成功。

**各条路线的可行性判断**

| 方案 | 可行性 | 使用体验与限制 | 建议 |
| --- | --- | --- | --- |
| 不用登录直接解析 | 高，已有解析器基础 | 不装扩展；站点、网络或视频要求验证时仍会失败 | 持续维护，但不承诺所有公开视频都能匿名解析 |
| 保留当前实时扩展 | 高，指定 Chrome 常开场景已验收 | 复用日常 Chrome 登录；一次设置后按需提供 Cookie | 继续保留；根据真实错误再判断是否需要补请求上下文或 Token 支持 |
| 不装扩展，读取外部浏览器数据 | 有条件可行，旧路线已有 | 浏览器锁库与数据解密是不同问题；关闭浏览器不代表一定能解决加密兼容性 | 借鉴检测、错误说明和用户可控流程；先做技术验证，不能直接替换现有可靠路线 |
| 在 REA 内嵌浏览器登录 | 架构可行，实际站点效果未验证 | 不装 Chrome 扩展，但需另行登录；是否能通过目标网站登录/验证要实测 | 若用户最在意免安装扩展，优先做小范围原型；需要会话读取和下载接入，不只是开一个网页 |
| 完全复刻原版本机助手，Chrome 常开且无扩展复用日常登录 | 当前证据不足，投入和维护不确定 | 涉及现代 Chrome 安全边界、权限、兼容性与封装接口；原版组件存在不等于可直接移植 | 不作为现在的确定性承诺；不先接入未知 DLL，不改变 Chrome 安全设置来换取“能用” |

“插件”要区分两类：Chrome 扩展用于浏览器会话辅助；yt-dlp 的 Token Provider 插件运行在下载器侧。采用后者不等于要求用户安装 Chrome 扩展，也不自动解决账号登录问题。

**技术依据及其边界**

- Chrome 官方 Cookie API 支持扩展在明确网站权限内读取 Cookie；这解释了扩展路线为何不需要自行处理 Chrome 磁盘加密。[Chrome Cookie API](https://developer.chrome.com/docs/extensions/reference/api/cookies)
- Google 从 Chrome 127 开始引入 Windows 应用绑定加密，意图让其他应用不能仅凭同一 Windows 用户身份直接解密 Chrome 的相关数据。这说明“复制数据库并解密”不是可以无条件长期保证的路线。[Google Chrome 安全说明](https://security.googleblog.com/2024/07/improving-security-of-chrome-cookies-on.html)
- Electron 官方提供应用自身 session 的 Cookie 查询 API，支持内嵌会话路线的架构可行性；该 API 不代表能自动读取用户日常 Chrome 的会话。[Electron Cookies](https://www.electronjs.org/docs/latest/api/cookies)
- yt-dlp 官方分别说明浏览器 Cookie、外部 JS 运行环境及 PO Token；它们解决不同问题。当前 PO Token 指南还提醒 Token 可能与视频/会话绑定，不推荐把手工取一次 Token 当作长期通用方案。[Cookie FAQ](https://github.com/yt-dlp/yt-dlp/wiki/FAQ)、[EJS](https://github.com/yt-dlp/yt-dlp/wiki/EJS)、[PO Token Guide](https://github.com/yt-dlp/yt-dlp/wiki/PO-Token-Guide)

**建议的下一步验证，而非立即重写授权系统**

1. 先选一个允许下载、无付费或额外访问限制的公开测试视频，保持 Chrome 打开。在原版不主动配置扩展辅助的条件下进行对照；记录原版派生进程的程序名、是否要求关闭/重启浏览器、解析及下载结果。需明确既有插件/缓存是否可能影响，不能把“本轮没点插件”当成从未用过插件。不得抓取命令行中的 Cookie、签名链接或请求正文并写日志。
2. 用相同视频和网络核对 REA，按错误类别区分登录状态、解析脚本、Token、网络与格式问题。确认是否真的存在“原版成功而 REA 失败”，再定位差距；原版也失败时不据此追求复制它的路径。
3. 若目标是免装 Chrome 扩展，先验证“REA 内登录一次 → 同链接解析 → 实际下载 → 应用重启后会话仍可用”。用户亲自完成登录/验证；无须自动化输入账号密码。成功标志是媒体产物和授权失效后的明确恢复流程。
4. 若证据指向播放请求/Token 差异，再按当前上游支持接口做小范围集成验证，覆盖不同视频与过期情况。原版扩展有相关代码不是必须复制的充分理由。

本次没有进行上述真实账号或下载实验，也没有确认原版的完整调用链。当前足够得出的结论是：**借鉴可行，已有具体可借鉴点；无需扩展的路线也可以开发，但不能把“日常 Chrome 常开、无需额外登录或扩展、永远直接读取成功”当作现有证据支持的承诺。**
