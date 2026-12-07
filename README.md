# ClaudeMom

**用自己的 API Key 连接 Claude 桌面版。macOS / Windows / Linux 均支持录制版（1p）与本机版（3p）双模式。**

<img src="docs/images/cover.jpg" alt="ClaudeMom" width="640">

Claude 桌面版一直有两种用法：

- **登录官方账号**：完整功能，Chat / Code / Cowork、电脑控制、语音输入都在
- **填 API Key（第三方 / 3p 模式）**：能用，但很多功能入口直接没了

ClaudeMom 提供一种**新的接入方式**：在本机把你的 API Key **变成「登录模式」**。Claude 桌面版看到的是一个已登录的账号，界面和功能都是登录版的；实际的模型请求走你自己的 Base URL + Key。也可以随时切到本机版（3p 网关模式），支持 Anthropic Messages 与 OpenAI Responses 上游。

不需要 Claude 账号，不改原版应用，不动官方登录态，官方 App 照常更新。

下载：[Releases](https://github.com/BigPizzaV3/ClaudeMom/releases/latest)（macOS 通用版 dmg / Windows exe）

友情链接：<a href="https://linux.do">LINUX DO</a>

## 三种接入方式对比

| | 登录官方账号 | API Key（3p 模式） | **ClaudeMom** |
|---|---|---|---|
| 需要 Claude 账号 | 要 | 不要 | **不要** |
| 模型来源 | 官方 | 你的 Key | **你的 Key** |
| Chat / Code / Cowork | ✅ | 部分 | **✅**（Linux 含 Chat / Code） |
| 电脑控制 / 语音输入 | ✅ | ❌ | **✅**（macOS / Windows） |
| 中文界面 | ✅ 但是不敢开 | ❌ | **✅** |

## 原理

本地起一个兼容服务，接管 Claude 桌面版的账号和功能请求：账号信息、功能开关按「已登录」返回，对话请求转发到你配置的上游。证书只在本机生效，随时可以取消信任。

## 完整模式功能

- **登录模式体验**：Chat / Code / Cowork（macOS / Windows）页签都能用，是原版客户端，不是网页套壳
- **多组上游**：每组一个 Base URL + Key，支持 Anthropic Messages 和 OpenAI Responses，随时切换，可拉取模型列表
- **一键导入**：cc-switch 的 Claude / Claude Desktop 供应商和使用 API Key 的 Codex Responses 供应商；也可以把 Magpie 的本机网关当上游
- **界面汉化**：完整中文界面
- **语音输入**：本地离线听写（SenseVoice，macOS / Windows），音频不出本机
- **电脑控制 / 后台模式**：较新的 macOS 上 Claude 会提示「暂不支持后台模式」，能力解锁页有开关可以解除版本限制（默认关）
- **Code 页签和命令行共用 `~/.claude`**：终端、其他工具里建的 Claude Code 会话也会出现在 Desktop 左侧列表
- **自动更新**仅在 macOS 和 Windows 上启用。macOS 版已签名并公证，下载即可打开

<img src="docs/images/claudemom.png" alt="ClaudeMom 主界面" width="640">

<img src="docs/images/claude-desktop.jpg" alt="Claude 桌面版登录模式" width="640">

## 使用

### macOS / Windows

1. 先装好官方 Claude Desktop 和 Node.js 22+
2. 打开 ClaudeMom，第一次按提示信任本地证书（只在本机生效）
3. 添加上游（或从 cc-switch 导入），选默认模型
4. 点「启动 Claude」，进去就是登录版界面

### Linux（录制版 1p + 本机版 3p）

Linux 同时支持**录制版（1p，默认）**和**本机版（3p）**双模式，均支持 Anthropic Messages 和 OpenAI Responses 上游。先安装官方 `claude-desktop` amd64 `.deb` 与 Node.js 22+：

- **录制版（1p，默认）**：提供完整中文界面、Skills、页面扩展 / Codex++ 拓展包、内置浏览器与扩展、并行子会话、会话同步和手机遥控，使用独立数据目录，不碰 `~/.config/Claude` 里的官方登录态与配置，也不会改动 `~/.config/Claude-3p/configLibrary`；开启「同步 3p 模式的会话」（默认开启）时，会与 `~/.config/Claude-3p/claude-code-sessions` 双向同步 Code 会话并备份变更前的元数据。首次使用需要安装 `libnss3-tools`（`.deb` 已列入推荐依赖），在 ClaudeMom 里点「信任证书」把本地 CA 写入当前用户的 NSS 证书库（已有 `~/.pki/nssdb` 或 `$XDG_DATA_HOME/pki/nssdb` 时优先沿用，均不存在时默认初始化 `~/.pki/nssdb` 以同时兼容各版本 Electron），无需管理员权限，随时可在「设置 → 本地根证书」里取消信任。Linux 暂不含 Cowork、电脑控制、Quick Write、录屏示教、模拟器控制、Artifact 独立 App 和本地语音输入。
- **本机版（3p）**：使用 Claude 自带界面直接连本机推理网关，不需要证书和 `libnss3-tools`。

Claude 运行时也可以在「设置 → 运行模式」里切换录制版和本机版。完全退出 Claude，再重新启动，所选模式就会生效。

意外中断后，重新打开 ClaudeMom 会尝试重连或恢复配置。系统托盘可用时，关窗会把 ClaudeMom 收到托盘，本地服务继续运行。要回到窗口，可以从托盘菜单选「显示 ClaudeMom」，也可以再启动一次 ClaudeMom。要退出，从托盘菜单选「退出（同时停止本地服务）」；没有可用托盘时，直接关窗就会退出。

点「停止」或退出 ClaudeMom 都会结束受管的 Claude Desktop（3p 模式同时恢复原 Profile）。3p 模式下如果原有配置库有备份，且运行中的网关配置库已被改动，ClaudeMom 会保留当前配置，并将原备份归档到 `Claude-3p` 目录下的 `configLibrary.claude-local-conflict-*`。

在 Ubuntu 上装好 Rust 后，可以从源码打包：

```bash
sudo apt update
sudo apt install build-essential pkg-config libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev patchelf libssl-dev libnss3-tools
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

Responses 适配暂不支持 Anthropic 托管工具、`tool_reference` 内容块或非空 `stop_sequences`，遇到这些请求会明确报错。OpenAI Chat Completions 和 Gemini 协议不在此次支持范围内。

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
npm run vite:build                 # 生成 Rust 测试所需的前端资源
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
