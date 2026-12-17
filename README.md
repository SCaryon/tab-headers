# Tab Headers

一个零依赖、纯本地运行的极简 Chrome（Manifest V3）扩展，支持**为不同的浏览器标签页独立配置自定义 HTTP 请求 Header**。

## 特性

- **按标签页完全隔离**：基于 Chrome MV3 `declarativeNetRequest.updateSessionRules` + `tabIds` 实现，每个标签页独立维护自己的请求头 KV，互不串扰。
- **输入即实时生效**：无需手动保存，输入框失焦或关闭弹窗时自动刷盘，支持单条勾选、整页总开关暂停、一键清空。
- **按标签页角标提示**：工具栏图标角标随标签页切换实时展示当前页已注入的条数（暂停时显示 `OFF`）。
- **跨标签页快捷复制**：当其他标签页已配置 Header 时，可一键复制过来微调。
- **关闭自动清理**：关闭标签页后自动移除对应的会话规则与临时存储，不留残留，零数据上报。

## 安装使用

1. 下载或克隆本仓库到本地：
   ```bash
   git clone git@github.com:SCaryon/tab-headers.git
   ```
2. 在 Chrome（或 Edge / Arc 等 Chromium 内核浏览器）地址栏打开 `chrome://extensions/`。
3. 开启右上角的 **开发者模式**。
4. 点击 **加载已解压的扩展程序**，选择本仓库目录。
5. 建议在浏览器工具栏中将 **Tab Headers** 固定（Pin），方便随时查看每个标签页的注入状态。

## 生效范围与验证

- 覆盖页面主请求（`main_frame`）、子框架（`sub_frame`）、XHR / Fetch 接口、静态资源以及 WebSocket 握手请求。
- 打开目标标签页的 DevTools → **Network** → 查看请求的 **Request Headers** 即可确认自定义 Header 已附加。
- 如果需要同时隔离同一域名下的 Cookie / 登录态，请配合浏览器的多 Profile（多用户窗口）使用。
