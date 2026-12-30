# ClaudeMom

**用自己的 API Key 连接 Claude 桌面版。macOS / Windows 提供完整功能模式，Linux 使用 3p 网关。**

<img src="docs/images/cover.jpg" alt="ClaudeMom" width="640">

Claude 桌面版一直有两种用法：

- **登录官方账号**：完整功能，Chat / Code / Cowork、电脑控制、语音输入都在
- **填 API Key（第三方 / 3p 模式）**：能用，但很多功能入口直接没了

在 macOS / Windows 上，ClaudeMom 提供一种**新的接入方式**：在本机把你的 API Key **变成「登录模式」**。Claude 桌面版看到的是一个已登录的账号，界面和功能都是登录版的；实际的模型请求走你自己的 Base URL + Key。在 Linux 上，ClaudeMom 通过本机 3p 网关接入官方 Claude Desktop，支持 Anthropic Messages 与 OpenAI Responses 上游。

不需要 Claude 账号，不改原版应用，不动官方登录态，官方 App 照常更新。

下载：[Releases](https://github.com/BigPizzaV3/ClaudeMom/releases/latest)（macOS 通用版 dmg / Windows exe）

友情链接：<a href="https://linux.do">LINUX DO</a>

## 三种接入方式对比（macOS / Windows）

| | 登录官方账号 | API Key（3p 模式） | **ClaudeMom** |
|---|---|---|---|
| 需要 Claude 账号 | 要 | 不要 | **不要** |
| 模型来源 | 官方 | 你的 Key | **你的 Key** |
| Chat / Code / Cowork | ✅ | 部分 | **✅** |
| 电脑控制 / 语音输入 | ✅ | ❌ | **✅** |
| 中文界面 | ✅ 但是不敢开 | ❌ | **✅** |

## 原理（macOS / Windows 完整模式）

本地起一个兼容服务，接管 Claude 桌面版的账号和功能请求：账号信息、功能开关按「已登录」返回，对话请求转发到你配置的上游。证书只在本机生效，随时可以取消信任。

## macOS / Windows 完整模式功能

- **登录模式体验**：Chat / Code / Cowork 三个页签都能用，是原版客户端，不是网页套壳
- **多组上游**：每组一个 Base URL + Key，支持 Anthropic Messages 和 OpenAI Responses，随时切换，可拉取模型列表
- **一键导入**：cc-switch 的 Claude / Claude Desktop 供应商和使用 API Key 的 Codex Responses 供应商；也可以把 Magpie 的本机网关当上游
- **界面汉化**：完整中文界面
- **语音输入**：本地离线听写（SenseVoice），音频不出本机
- **电脑控制 / 后台模式**：较新的 macOS 上 Claude 会提示「暂不支持后台模式」，高级里有开关可以解除版本限制（默认关）
- **Code 页签和命令行共用 `~/.claude`**：终端、其他工具里建的 Claude Code 会话也会出现在 Desktop 左侧列表
- **自动更新**；macOS 版已签名 + 公证，下载即可打开

<img src="docs/images/claudemom.png" alt="ClaudeMom 主界面" width="640">

<img src="docs/images/claude-desktop.jpg" alt="Claude 桌面版登录模式" width="640">

## 使用

### macOS / Windows

1. 先装好官方 Claude Desktop 和 Node.js 22+
2. 打开 ClaudeMom，第一次按提示信任本地证书（只在本机生效）
3. 添加上游（或从 cc-switch 导入），选默认模型
4. 点「启动 Claude」，进去就是登录版界面

#### 本地服务启动超时或提前退出

点报错旁的「打开日志目录」，查看 `proxy.log` 最后几行。每次启动本地服务都会重写这份日志，请在重试前保存需要的内容。

- Windows 可在文件资源管理器地址栏输入 `%USERPROFILE%\.claude-mom\claude-local`。
- macOS 可在访达按 `⌘⇧G`，输入 `~/.claude-mom/claude-local`。
- 如果设置过 `CLAUDE_MOM_STATE_DIR`，日志在该目录的 `claude-local` 子目录。宿主的启动和自动接管记录在上一级的 `claude-mom.log`。

`readiness write failed` 表示写入就绪文件时遇到错误。短暂占用会自动重试，若仍失败，请检查目录写入权限及文件占用情况。若提示 `127.0.0.1` 健康检查失败，请检查安全软件是否拦截了 Node.js 的本机连接。反馈问题时请附上报错和最近几行启动日志，隐去用户名、密钥和私人路径，避免上传整个数据目录。

### Linux 3p 网关

Linux 目前只提供 3p 网关模式，在 Ubuntu 24.04 amd64 上使用官方 `claude-desktop 6.28899.6` amd64 `.deb` 验证过。安装 Node.js 22 或更新版本，在 ClaudeMom 里添加上游、选好默认模型，再点「启动 Claude」。3p 网关支持 Anthropic Messages 和 OpenAI Responses，无需配置系统证书。

意外中断后，重新打开 ClaudeMom 会尝试重连或恢复配置。系统托盘可用时，关窗会把 ClaudeMom 收到托盘，网关继续运行。要回到窗口，可以从托盘菜单选「显示 ClaudeMom」，也可以再启动一次 ClaudeMom。要退出，从托盘菜单选「退出（同时停止本地服务）」；没有可用托盘时，直接关窗就会退出。

点「停止」或退出 ClaudeMom 都会结束受管的 Claude Desktop 并恢复原 Profile。如果原有配置库有备份，且运行中的网关配置库已被改动，ClaudeMom 会保留当前配置，并将原备份归档到 `Claude-3p` 目录下的 `configLibrary.claude-local-conflict-*`。

在 Ubuntu 上装好 Rust 后，可以从源码打包：

```bash
sudo apt update
sudo apt install build-essential pkg-config libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev patchelf libssl-dev
cd apps/claude-mom
npm ci
npm run tauri -- build --bundles deb
```

### 上游协议

在上游的「接口协议」中选择对应格式；已有配置默认使用 Anthropic Messages。

| 接口协议 | Base URL 示例 | 模型请求地址 |
| --- | --- | --- |
| Anthropic Messages | `https://api.example.com`（不带 `/v1`） | `https://api.example.com/v1/messages` |
| OpenAI Responses | `https://api.example.com` 或 `https://api.example.com/v1` | `https://api.example.com/v1/responses` |

OpenAI Responses 在本机转换文本、图片、PDF、函数工具调用和流式回复，无需额外的协议转换代理。模型填写上游实际接受的模型 ID。导入 cc-switch 的 Claude Desktop Responses 配置时，会把 Claude 模型别名换成路由对应的实际模型；导入 Codex 配置时，读取当前供应商的地址、API Key 和模型。仅支持 API Key 配置，托管 OAuth 或官方账号登录条目会跳过。

使用 Responses 时，消息和工具结果里的内嵌 WebP 截图会在本机转为 JPEG，兼容只接收 JPEG 或 PNG 的上游。已有会话重发历史消息或使用 `/compact` 时同样生效，无需改写历史文件。原图、预览和 Anthropic Messages 请求保持不变。

Responses 适配暂不支持 Anthropic 托管工具（`tools` 里的内置工具定义）或非空 `stop_sequences`，遇到这些请求会明确报错。工具搜索、联网搜索等托管工具留在历史里的内容块不会报错，转换逻辑与 cc-switch 一致：配对的 `server_tool_use` 与 `web_search_tool_result` 还原为 Responses 的 `web_search_call`，其余这类块（`tool_reference`、`tool_search_tool_result`、`web_fetch_tool_result` 等）在消息里跳过，工具结果里的转成按键排序的 JSON 文本保留给模型。OpenAI Chat Completions 和 Gemini 协议不在此次支持范围内。

欢迎提 issue 和 PR，一起把 Claude 桌面版用得更顺手！

## 结构

| 目录 | 说明 |
|---|---|
| `crates/claude-local` | 核心：本地兼容服务（`runtime/`）、证书、profile 切换、启动 / 停止、听写。 |
| `apps/claude-mom` | ClaudeMom 桌面程序（Tauri + React）。 |

## 开发

```bash
cd apps/claude-mom
npm install
npm run check && npm test          # 前端
cargo test --workspace             # Rust（在仓库根目录）
npx tauri build --bundles app      # 打包 macOS .app
node scripts/relaunch-local.mjs    # 构建并重启本地实例（在仓库根目录）
```

核心的 Node 测试：`cd crates/claude-local/runtime && node --test managed.test.mjs proxy.test.mjs`
（需要本地测试证书：`scripts/gen-ca.sh`）。

协议转换和请求转发测试不需要证书，在 Linux / macOS / Windows 上均可运行：

```bash
cd crates/claude-local/runtime
node --test gateway-only.test.mjs gateway.test.mjs responses.test.mjs
```

## 许可

AGPL-3.0-only
