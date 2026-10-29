# Chrome 实时授权：安装与验收

适用版本：1.0.3 验收版。第一版仅支持 YouTube。完成标准是 **Chrome 保持打开，同一个链接能解析并下载；登录失效或网站要求验证时，明确引导重新授权**。自动化测试通过不等于真实网站验收通过。

## 一次性设置

风险与范围：扩展获得 YouTube Cookie 的读取权限，相当于允许 XGet 使用你的 YouTube 登录状态。扩展没有其他网站权限、没有内容脚本，也不上传 Cookie 到助手服务器。软件会修改当前 Windows 用户的一条本机通信注册项，不需要管理员权限，不更改 Chrome 的安全启动参数。

1. 启动 **1.0.3**，打开软件设置，点击“安装本机助手”。
   成功标志：状态显示“本机助手已安装”。这一步只安装通信入口，不读取 Cookie。
2. 点击“打开扩展文件夹”。保留这个文件夹的位置。
   成功标志：文件夹中能看到 `manifest.json`、`background.js` 等文件。
3. 在 Chrome 地址栏输入 `chrome://extensions`，手动打开“开发者模式”，点击“加载已解压的扩展程序”，选择第 2 步打开的文件夹。
   成功标志：看到“XGet YouTube 登录助手”，扩展 ID 为 `lilklfijmpefnimmamnaebbkjeolbjkp`。这是尚未上架商店的本地扩展，只有本机明确加载后才生效。
4. 点击 Chrome 工具栏的扩展图标，打开“XGet YouTube 登录助手”。在 YouTube 登录，确认待下载视频可以播放，再点击“授权 / 重新授权连接”；按 Chrome 提示允许 YouTube 访问权限。
   成功标志：扩展显示“软件已确认授权并连接（窗口编号 xxxxxxxx）”，编号与软件设置一致。**Chrome 保持打开。** “检查视图：Service Worker”是扩展管理页的信息，请从地址栏右侧拼图菜单点击扩展名称，打开含三个操作按钮的弹窗完成这一步。
5. 回到 XGet 设置：勾选“使用浏览器 Cookie”，浏览器选择 Chrome，来源选择“Chrome 实时扩展（YouTube）”，关闭隐私模式并保存。
   成功标志：重新打开设置并刷新连接，显示“已连接且已授权”。
6. 粘贴同一个视频链接，解析、选择画质并下载。
   成功标志：解析显示视频信息，下载完成；若选 4K，应另行核对实际文件为 3840×2160（视源视频而定），不能只看界面文字。

旧安装版 1.0.2 没有此功能。升级到不同安装目录后，需在新版本重新点击“安装本机助手”；如果旧扩展目录已被升级安装器移除，需重新加载新目录的扩展。开发目录、免安装目录与正式安装目录不要混用。

## 登录失效时

收到 `SESSION_REAUTH_REQUIRED`，保持 Chrome 打开，去 YouTube 重新登录或完成真人验证，确认同一个视频可以播放，然后在扩展中点击重新授权，返回软件重试。软件不会自动改用匿名访问，也不会自动关闭 Chrome。此错误也可能由网站对网络或账户的验证触发，不等于软件已证明密码过期。

收到 `BROWSER_EXTENSION_REQUIRED`，先确认 XGet 已打开、助手已安装，再打开扩展点击授权连接。Chrome 与软件启动顺序不同，自动重连最长可能等待约一分钟；手动点击可立即连接。

## 撤销与数据范围

- 扩展中的“撤销授权”会移除 YouTube 网站权限，软件中的“撤销实时授权”也会通知已连接扩展移除权限，并终止使用实时授权的当前任务。若扩展离线，可直接在 Chrome 扩展管理中移除它。
- 关闭 Cookie 或开启隐私模式并保存，会撤销当前实时授权并停止相关任务。其他浏览器/其他网站仍可手动选择旧版数据库方式，该方式可能需要关闭浏览器。
- Cookie 不返回界面、不写日志或 Git。解析与下载分别获取新快照，存入各自独立的临时 Cookie 文件，正常完成、失败、取消后删除。断电或强制终止整个应用仍可能留下临时目录；本版本尚未实现崩溃后残留自动清理，不应声称完全不落盘。
- 普通本机用户目录与随机管道令牌隔离通信；本方案不防范已经控制同一 Windows 账户的恶意程序。
- 助手注册项：`HKCU\Software\Google\Chrome\NativeMessagingHosts\com.xgetclone.browser_auth`。助手目录在应用用户数据下的 `XGetClone\browser-bridge`。卸载软件目前不会自动清除此注册项；注册项不包含 Cookie。删除扩展即可停止其授权访问。需要完全清理时，先确认没有相关任务，再仅清理该注册项及该专属助手目录。

## 开发验证

本地针对性测试使用虚构 Cookie、隔离临时目录和模拟网页响应，不访问个人账户。不要盲跑 `npm test`。测试入口为 `test:browser-auth`、`test:parse`、`test:format-engine` 和 `test:parse-ui`。真实验收还必须覆盖：Chrome 全程运行、同链接解析后成功下载、实际媒体检查，以及错误提示恢复路径。不要为了测试过期而擅自退出用户账户。

技术依据：[Chrome Cookie API](https://developer.chrome.com/docs/extensions/reference/api/cookies)、[Chrome Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)。
